/**
 * Per-line pricing of a cart: how every discount lands on each line, and the GST on each line.
 *
 * Pure. Called by the pricing engine, so a quote, the order it places and the invoice it later
 * produces all read the SAME per-line numbers.
 *
 * Two bases matter, and they are not the same thing:
 *
 *   supply value S   = line price − the discount the RETAILER funds. What the retailer sold the goods
 *                      for, and what the GST invoice is written on. A discount ClosetX funds (a ClosetX
 *                      coupon, loyalty points) is ClosetX paying the retailer, not a cut in the price,
 *                      so it does NOT lower S. (Decision Q7.)
 *   charged base     = what the customer's GST is computed on. Two global modes, `coupon_gst_mode`:
 *     'customer'  the platform discount is a payment against the tax-inclusive total: the customer pays
 *                 tax on the full S. ClosetX reimburses exactly the discount.
 *     'platform'  the customer's price is unchanged (tax on the price after every discount); ClosetX pays
 *                 the difference between the tax on S and the tax the customer was charged, as a top-up
 *                 on top of the discount it reimburses.
 *   Either way: invoice total = S + tax(S) = customer pays + ClosetX pays.
 */
import { allocateProportional } from '@/shared/money/allocate.js';
import { lineGst, ratePctToBp, type TaxSplit } from '@/shared/money/gst.js';

export type CouponGstMode = 'customer' | 'platform';

export type PricingLineInput = { lineId: string; unitPricePaise: number; qty: number; gstRatePct: number };

export type DiscountTotals = {
  retailerPromoPaise: number;
  platformPromoPaise: number;
  couponPaise: number;
  pointsPaise: number;
  /** The part of all four that the retailer itself bears (promotion.funded_by = retailer). */
  retailerFundedPaise: number;
};

export type LinePricing = {
  retailerPromo: number;
  platformPromo: number;
  coupon: number;
  points: number;
  retailerFunded: number;
  /** Tax the CUSTOMER is charged on this line (what `order_items.gst_alloc_paise` stores). */
  gst: number;
  /** ClosetX-paid top-up so the invoice can carry tax on the full supply value ('platform' mode only). */
  gstTopUp: number;
  /** Value of supply of this line: the GST invoice's taxable value. */
  supplyPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
};

export type CartPricing = {
  lines: Map<string, LinePricing>;
  /** Σ taxable base the customer's tax is computed on. */
  chargedBasePaise: number;
  supplyValuePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  gstTopUpPaise: number;
};

/**
 * Spread each discount over the lines in proportion to price, by largest remainder: every share is
 * whole paise and the shares add up to the total EXACTLY. On an all-free cart (nothing to weigh by)
 * whatever there is rides on the last line.
 */
function splitBy(total: number, weights: number[]): number[] {
  return weights.some((w) => w > 0)
    ? allocateProportional(total, weights)
    : weights.map((_, i) => (i === weights.length - 1 ? total : 0));
}

export function priceLines(input: {
  lines: PricingLineInput[];
  discounts: DiscountTotals;
  mode: CouponGstMode;
  split: TaxSplit;
}): CartPricing {
  const { lines, discounts, mode, split } = input;
  const gross = lines.map((l) => l.unitPricePaise * l.qty);
  const retailerPromo = splitBy(discounts.retailerPromoPaise, gross);
  const platformPromo = splitBy(discounts.platformPromoPaise, gross);
  const coupon = splitBy(discounts.couponPaise, gross);
  const points = splitBy(discounts.pointsPaise, gross);
  const discountOf = (i: number) => retailerPromo[i]! + platformPromo[i]! + coupon[i]! + points[i]!;

  // The retailer's own share follows each line's discount, so it can never exceed what the line was given.
  const lineDiscounts = lines.map((_, i) => discountOf(i));
  const funded = lineDiscounts.some((d) => d > 0)
    ? allocateProportional(discounts.retailerFundedPaise, lineDiscounts)
    : lines.map(() => 0);

  const out = new Map<string, LinePricing>();
  const totals: CartPricing = {
    lines: out,
    chargedBasePaise: 0,
    supplyValuePaise: 0,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: 0,
    gstTopUpPaise: 0,
  };
  lines.forEach((l, i) => {
    const rateBp = ratePctToBp(l.gstRatePct);
    const supplyPaise = Math.max(0, gross[i]! - funded[i]!);
    const afterAllDiscounts = Math.max(0, gross[i]! - discountOf(i));
    const chargedBase = mode === 'customer' ? supplyPaise : afterAllDiscounts;
    const charged = lineGst(chargedBase, rateBp, split);
    const invoiced = lineGst(supplyPaise, rateBp, split);
    const gstTopUp = mode === 'customer' ? 0 : invoiced.totalPaise - charged.totalPaise;
    out.set(l.lineId, {
      retailerPromo: retailerPromo[i]!,
      platformPromo: platformPromo[i]!,
      coupon: coupon[i]!,
      points: points[i]!,
      retailerFunded: funded[i]!,
      gst: charged.totalPaise,
      gstTopUp,
      supplyPaise,
      cgstPaise: charged.cgstPaise,
      sgstPaise: charged.sgstPaise,
      igstPaise: charged.igstPaise,
    });
    totals.chargedBasePaise += chargedBase;
    totals.supplyValuePaise += supplyPaise;
    totals.cgstPaise += charged.cgstPaise;
    totals.sgstPaise += charged.sgstPaise;
    totals.igstPaise += charged.igstPaise;
    totals.gstTopUpPaise += gstTopUp;
  });
  return totals;
}
