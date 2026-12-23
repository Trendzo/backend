/**
 * Per-line GST and the invoice written on the value of supply (audit INV-H1, INV-H2, ENG-3; decisions Q7, Q12).
 */
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { invoiceLines, invoices, orderItems, platformConfig, promotions } from '@/db/schema/index.js';
import { priceLines, type CouponGstMode } from '@/shared/discounts/line-pricing.js';
import { newId } from '@/shared/ids.js';
import { lineGst } from '@/shared/money/gst.js';
import { previewCycle } from '@/shared/settlement/run-cycle.js';
import {
  auth, body, captureGatewayPayment, closeOrder, createMoneyWorld, driveToDelivered, orderRow, retireOutboxBacklog,
} from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(retireOutboxBacklog);

const line = (lineId: string, unitPricePaise: number, gstRatePct = 18, qty = 1) => ({ lineId, unitPricePaise, qty, gstRatePct });
const NO_DISCOUNT = { retailerPromoPaise: 0, platformPromoPaise: 0, couponPaise: 0, pointsPaise: 0, retailerFundedPaise: 0 };

describe('lineGst', () => {
  it('intra-state: CGST and SGST are equal halves, each rounded on its own', () => {
    expect(lineGst(255_000, 1800, 'intra_state')).toEqual({ cgstPaise: 22_950, sgstPaise: 22_950, igstPaise: 0, totalPaise: 45_900 });
    const odd = lineGst(1_001, 500, 'intra_state'); // 2.5% each of 10.01 = 0.25 paise... rounds per half
    expect(odd.cgstPaise).toBe(odd.sgstPaise);
    expect(odd.totalPaise).toBe(odd.cgstPaise * 2);
  });
  it('inter-state: all IGST; nothing for a free or zero-rated line', () => {
    expect(lineGst(255_000, 1800, 'inter_state')).toEqual({ cgstPaise: 0, sgstPaise: 0, igstPaise: 45_900, totalPaise: 45_900 });
    expect(lineGst(0, 1800, 'intra_state').totalPaise).toBe(0);
    expect(lineGst(10_000, 0, 'inter_state').totalPaise).toBe(0);
  });
});

describe('priceLines: discounts spread exactly, tax per line', () => {
  it('shares always add up to the aggregate exactly, whatever the split', () => {
    const lines = [line('a', 33_333), line('b', 33_333), line('c', 33_334)];
    const out = priceLines({
      lines,
      discounts: { ...NO_DISCOUNT, couponPaise: 100, pointsPaise: 7 },
      mode: 'platform',
      split: 'intra_state',
    });
    const sum = (k: 'coupon' | 'points') => [...out.lines.values()].reduce((s, a) => s + a[k], 0);
    expect(sum('coupon')).toBe(100);
    expect(sum('points')).toBe(7);
  });

  it('a tiny last line is not handed the whole rounding remainder, and a free line gets nothing', () => {
    const tiny = priceLines({ lines: [line('a', 1_000), line('b', 1_000), line('c', 1)], discounts: { ...NO_DISCOUNT, platformPromoPaise: 3 }, mode: 'platform', split: 'intra_state' });
    expect(tiny.lines.get('c')!.platformPromo).toBeLessThanOrEqual(1);
    expect([...tiny.lines.values()].reduce((s, a) => s + a.platformPromo, 0)).toBe(3);
    const free = priceLines({ lines: [line('a', 0), line('b', 500)], discounts: { ...NO_DISCOUNT, couponPaise: 99 }, mode: 'platform', split: 'intra_state' });
    expect(free.lines.get('a')!.coupon).toBe(0);
    expect(free.lines.get('b')!.coupon).toBe(99);
    const allFree = priceLines({ lines: [line('a', 0), line('b', 0)], discounts: NO_DISCOUNT, mode: 'platform', split: 'intra_state' });
    expect(allFree.chargedBasePaise).toBe(0);
  });

  it('mixed 5% and 18% lines are taxed at their own rates, not an average', () => {
    const out = priceLines({ lines: [line('a', 100_000, 5), line('b', 100_000, 18)], discounts: NO_DISCOUNT, mode: 'customer', split: 'inter_state' });
    expect(out.lines.get('a')!.gst).toBe(5_000);
    expect(out.lines.get('b')!.gst).toBe(18_000);
    expect(out.igstPaise).toBe(23_000);
  });

  // The example from the decision board: a Rs 2,550 item at 18% and a Rs 100 ClosetX coupon.
  const ITEM = [line('a', 255_000, 18)];
  const COUPON = { ...NO_DISCOUNT, couponPaise: 10_000 }; // platform-funded: retailerFunded = 0
  it("'customer' mode: the coupon is a payment; the customer pays tax on the full Rs 2,550", () => {
    const p = priceLines({ lines: ITEM, discounts: COUPON, mode: 'customer', split: 'intra_state' });
    const l = p.lines.get('a')!;
    expect(l.supplyPaise).toBe(255_000);
    expect(l.gst).toBe(45_900);
    expect(l.gstTopUp).toBe(0);
    // customer pays 255,000 - 10,000 + 45,900 = Rs 2,909
    expect(255_000 - 10_000 + l.gst).toBe(290_900);
  });
  it("'platform' mode: the customer's price is unchanged and ClosetX pays the GST on its coupon", () => {
    const p = priceLines({ lines: ITEM, discounts: COUPON, mode: 'platform', split: 'intra_state' });
    const l = p.lines.get('a')!;
    expect(l.supplyPaise).toBe(255_000);
    expect(l.gst).toBe(44_100); // 18% of 2,450
    expect(l.gstTopUp).toBe(1_800); // tax on the 100 coupon
    expect(255_000 - 10_000 + l.gst).toBe(289_100);
  });
  it('a retailer-funded discount is a real price cut: it lowers the supply value in both modes', () => {
    for (const mode of ['customer', 'platform'] as CouponGstMode[]) {
      const p = priceLines({ lines: ITEM, discounts: { ...NO_DISCOUNT, couponPaise: 10_000, retailerFundedPaise: 10_000 }, mode, split: 'intra_state' });
      expect(p.lines.get('a')!.supplyPaise).toBe(245_000);
      expect(p.lines.get('a')!.gstTopUp).toBe(0);
    }
  });

  it('property: invoice total = customer pays + ClosetX pays, in either mode, for random carts', () => {
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n);
    for (let t = 0; t < 400; t++) {
      const lines = Array.from({ length: 1 + rnd(4) }, (_, i) => line(`l${i}`, 1 + rnd(500_000), [0, 5, 12, 18][rnd(4)]!, 1 + rnd(3)));
      const gross = lines.reduce((s, l) => s + l.unitPricePaise * l.qty, 0);
      const total = Math.floor(gross * (rnd(60) / 100));
      const parts = [rnd(total + 1), 0, 0, 0];
      parts[1] = rnd(total - parts[0]! + 1);
      parts[2] = rnd(total - parts[0]! - parts[1]! + 1);
      parts[3] = total - parts[0]! - parts[1]! - parts[2]!;
      const retailerFunded = rnd(total + 1);
      const mode: CouponGstMode = rnd(2) ? 'customer' : 'platform';
      const split = rnd(2) ? 'intra_state' : 'inter_state';
      const p = priceLines({
        lines,
        discounts: { retailerPromoPaise: parts[0]!, platformPromoPaise: parts[1]!, couponPaise: parts[2]!, pointsPaise: parts[3]!, retailerFundedPaise: retailerFunded },
        mode,
        split,
      });
      let invoiceTax = 0;
      let customerPays = 0;
      let platformPays = 0;
      for (const l of lines) {
        const r = p.lines.get(l.lineId)!;
        const g = l.unitPricePaise * l.qty;
        const disc = r.retailerPromo + r.platformPromo + r.coupon + r.points;
        invoiceTax += r.gst + r.gstTopUp;
        customerPays += Math.max(0, g - disc) + r.gst;
        platformPays += Math.max(0, disc - r.retailerFunded) + r.gstTopUp;
        expect(r.retailerFunded).toBeLessThanOrEqual(disc);
        if (split === 'intra_state') expect(r.cgstPaise).toBe(r.sgstPaise);
      }
      const invoiceTotal = p.supplyValuePaise + invoiceTax;
      // Tolerance of one paisa per line: a line's discount can exceed its price by the rounding crumb.
      expect(Math.abs(invoiceTotal - (customerPays + platformPays))).toBeLessThanOrEqual(lines.length);
    }
  });
});

describe('a delivered order carries the same numbers on its invoice, its lines and its settlement', () => {
  async function orderWithPlatformCoupon(mode: CouponGstMode) {
    await db.update(platformConfig).set({ value: mode }).where(eq(platformConfig.key, 'coupon_gst_mode'));
    try {
      const world = await createMoneyWorld(app);
      const code = `Q7${mode.toUpperCase()}${Date.now()}`;
      await db.insert(promotions).values({
        id: newId('prm'), name: code, mechanism: 'coupon', discountType: 'flat_amount', issuerType: 'admin',
        fundedBy: 'platform', appliedTo: 'coupon', config: { amountPaise: 5000 }, status: 'active',
        validFrom: new Date(Date.now() - 86_400_000), validUntil: new Date(Date.now() + 86_400_000),
      });
      const res = await app.inject({
        method: 'POST', url: '/api/v1/consumer/checkout', headers: auth(world.consumerToken),
        payload: { storeId: world.storeId, items: [{ variantId: world.variantId, qty: 1 }], deliveryMethod: 'standard', paymentMethod: 'upi', addressId: world.addressId, couponCode: code },
      });
      expect(res.statusCode, res.body).toBe(200);
      const orderId = body(res).data.orderId as string;
      await captureGatewayPayment(orderId);
      await driveToDelivered(world, orderId);
      await closeOrder(orderId);
      return { world, orderId };
    } finally {
      await db.update(platformConfig).set({ value: 'platform' }).where(eq(platformConfig.key, 'coupon_gst_mode'));
    }
  }

  for (const mode of ['customer', 'platform'] as CouponGstMode[]) {
    it(`coupon_gst_mode = ${mode}`, async () => {
      const { world, orderId } = await orderWithPlatformCoupon(mode);
      const order = await orderRow(orderId);
      expect(order.moneyRulesVersion).toBe(3);
      expect(order.couponGstMode).toBe(mode);
      const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
      const invoice = (await db.query.invoices.findFirst({ where: and(eq(invoices.orderId, orderId), eq(invoices.kind, 'tax_invoice')) }))!;
      const lines = await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));

      // The invoice is written on the value of supply: the platform coupon does not lower it.
      expect(invoice.calcVersion).toBe(2);
      expect(invoice.taxableValuePaise).toBe(order.itemsSubtotalPaise);
      expect(invoice.discountPaise).toBe(0);
      expect(invoice.tcsPaise).toBeGreaterThanOrEqual(0);
      // TCS is a memo: the total is exactly taxable + tax (no TCS inside it).
      expect(invoice.grandTotalPaise).toBe(invoice.taxableValuePaise + invoice.cgstPaise + invoice.sgstPaise + invoice.igstPaise);
      // The header is the sum of its lines, and each line of the order is one line of the invoice.
      expect(lines.length).toBe(items.length);
      expect(lines.reduce((s, l) => s + l.lineTotalPaise, 0)).toBe(invoice.grandTotalPaise);
      // What the customer paid for goods + ClosetX's share = the invoice total.
      const customerPaidForGoods = order.grandTotalPaise - order.deliveryFeePaise - order.handlingFeePaise - order.convenienceFeePaise;
      expect(customerPaidForGoods + invoice.platformFundedPaise).toBe(invoice.grandTotalPaise);
      expect(invoice.platformFundedPaise).toBe(5000 + order.gstTopUpPaise);
      expect(order.gstTopUpPaise).toBe(mode === 'platform' ? items.reduce((s, i) => s + i.gstTopUpAllocPaise, 0) : 0);
      if (mode === 'customer') expect(order.gstTopUpPaise).toBe(0);

      // Settlement reimburses exactly what the invoice says ClosetX pays.
      const preview = await previewCycle({ storeId: world.storeId, cutoff: new Date() });
      expect(preview.orders[0]!.settlement.reimbursementPaise).toBe(invoice.platformFundedPaise);
    });
  }
});
