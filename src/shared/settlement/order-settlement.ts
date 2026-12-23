/**
 * The one definition of what a single order settles to.
 *
 * Payout runs, the admin preview, the retailer "upcoming" screen, statements and
 * post-payout recoveries all read this function, so they cannot disagree. It used to exist
 * three times (payout-math, the retailer earnings screen, statement TCS), each slightly
 * different.
 *
 * The retailer is entitled to what it sold, not to what the customer paid:
 *
 *   net = gross                      the order's grand total (what the customer was charged)
 *       − feesWithheld               delivery + handling + convenience: platform revenue
 *       − returnedItems              customer-paid value of items that came back (no sale)
 *       + reimbursement              discounts the PLATFORM funded on the items that were kept
 *       − storeCashHeld              cash the store itself collected (it already has it)
 *       − commission − commissionTax − tcs
 *       − refunds                    refunds that are not returns (goodwill / issue refunds)
 *
 * Commission base = kept item subtotal − retailer-funded discounts (a platform-funded discount
 * does not reduce it). TCS base = taxable value of the kept items, i.e. net of returns.
 * Orders placed under money rules 1 (before promotion funding existed) treat every discount as
 * platform-funded, so one formula serves every era and only the funding split differs. Rules 3 add
 * the GST top-up (ClosetX pays the GST on its own discounts) to the reimbursement and take the TCS
 * base on the value of supply, because the invoice is written on that.
 *
 * Everything here is integer paise. Nothing is read from the clock or the database: the
 * caller supplies a fully loaded `SettlementOrder`.
 */
import { allocateProportional } from '@/shared/money/allocate.js';
import { computeTcs } from '@/shared/money/tcs.js';

export type SettlementLine = {
  lineSubtotalPaise: number;
  /** Sum of the four per-line discount allocations (retailer promo, platform promo, coupon, points). */
  discountAllocPaise: number;
  gstAllocPaise: number;
  /** Rules 3: the part of this line's discount the retailer funds (exact, stored at placement). */
  retailerFundedAllocPaise?: number;
  /** Rules 3 ('platform' mode): GST ClosetX pays on this line so the invoice carries tax on the full value. */
  gstTopUpAllocPaise?: number;
  /** False when the customer did not keep the item (returned, refused, cancelled, refunded). */
  sold: boolean;
};

export type SettlementOrder = {
  itemsSubtotalPaise: number;
  retailerPromoPaise: number;
  platformPromoPaise: number;
  couponPaise: number;
  pointsRedeemedPaise: number;
  taxPaise: number;
  deliveryFeePaise: number;
  handlingFeePaise: number;
  convenienceFeePaise: number;
  grandTotalPaise: number;
  moneyRulesVersion: number;
  retailerFundedDiscountPaise: number;
  platformFeeBpSnap: number;
  /** Admin per-order commission override (absolute paise). 0 = none. */
  platformFeeOverridePaise: number;
  tcsRateBpSnap: number;
  /**
   * The TDS rule this order settles under: the snapshot of the payout that claimed it, or the decision the
   * current run made for it. Absent means no TDS. Never looked up here, so a recomputation cannot move.
   */
  tds?: TdsSnapshot | undefined;
  /** Cash collected at COD delivery/pickup that the STORE holds (not a driver). 0 otherwise. */
  storeCashHeldPaise: number;
  lines: SettlementLine[];
  /** Succeeded refunds on this order that are not tied to returned items. */
  nonReturnRefundsPaise: number;
};

export type TdsSnapshot = { rateBp: number; base: 'taxable' | 'gross' };

export type SettlementRules = {
  /** GST on the platform's commission, basis points (config `gst_rate_bp`). */
  commissionGstRateBp: number;
};

export type OrderSettlement = {
  grossPaise: number;
  feesWithheldPaise: number;
  returnedItemsPaise: number;
  reimbursementPaise: number;
  storeCashHeldPaise: number;
  commissionPaise: number;
  commissionTaxPaise: number;
  tcsPaise: number;
  /** The rate the TCS was taken at (the order's snapshot). */
  tcsRateBpSnap: number;
  tdsPaise: number;
  tdsRateBpSnap: number;
  /** What the TDS was taken on; 0 when there is none. */
  tdsBasePaise: number;
  /** The kept sales, before and after GST: what TCS and TDS are measured on. */
  salesTaxablePaise: number;
  salesGrossPaise: number;
  refundsPaise: number;
  netPaise: number;
};

const sum = (xs: readonly number[]) => xs.reduce((a, x) => a + x, 0);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** floor(amount × bp / 10000) without leaving integer range for large amounts. */
const bpOf = (amountPaise: number, bp: number) => Number((BigInt(amountPaise) * BigInt(bp)) / 10_000n);

export function computeOrderSettlement(order: SettlementOrder, rules: SettlementRules): OrderSettlement {
  const discountTotal =
    order.retailerPromoPaise + order.platformPromoPaise + order.couponPaise + order.pointsRedeemedPaise;

  // Retailer-funded part of the discount (0 under rules 1: everything is reimbursed).
  const retailerFunded =
    order.moneyRulesVersion >= 2 ? clamp(order.retailerFundedDiscountPaise, 0, discountTotal) : 0;

  // Spread the retailer-funded discount over the lines by value so a partial return takes its
  // fair share of it back (largest remainder: the shares add up exactly).
  const lineValues = order.lines.map((l) => l.lineSubtotalPaise);
  const fundedByLine =
    order.moneyRulesVersion >= 3
      ? order.lines.map((l) => l.retailerFundedAllocPaise ?? 0)
      : retailerFunded > 0 && sum(lineValues) > 0
        ? allocateProportional(retailerFunded, lineValues)
        : lineValues.map(() => 0);

  let itemsReturned = 0;
  let discountReturned = 0;
  let gstReturned = 0;
  let retailerFundedReturned = 0;
  let gstTopUpKept = 0;
  order.lines.forEach((line, i) => {
    if (line.sold) {
      gstTopUpKept += line.gstTopUpAllocPaise ?? 0;
      return;
    }
    itemsReturned += line.lineSubtotalPaise;
    discountReturned += line.discountAllocPaise;
    gstReturned += line.gstAllocPaise;
    retailerFundedReturned += fundedByLine[i] ?? 0;
  });

  const itemsKept = Math.max(0, order.itemsSubtotalPaise - itemsReturned);
  const discountKept = clamp(discountTotal - discountReturned, 0, discountTotal);
  const retailerFundedKept = clamp(retailerFunded - retailerFundedReturned, 0, discountKept);
  const platformFundedKept = discountKept - retailerFundedKept;

  const feesWithheld = order.deliveryFeePaise + order.handlingFeePaise + order.convenienceFeePaise;
  const returnedItems = clamp(
    itemsReturned - discountReturned + gstReturned,
    0,
    Math.max(0, order.grandTotalPaise - feesWithheld),
  );

  const commissionBase = Math.max(0, itemsKept - retailerFundedKept);
  const commission =
    order.platformFeeOverridePaise > 0
      ? Math.min(order.platformFeeOverridePaise, commissionBase)
      : bpOf(commissionBase, order.platformFeeBpSnap);
  // Half-up so a one-paise commission still carries its tax; the payout sums these rows.
  const commissionTax = Number(
    (BigInt(commission) * BigInt(rules.commissionGstRateBp) + 5_000n) / 10_000n,
  );
  // Rules 3 write the invoice on the value of supply, so TCS is taken on that; earlier orders on the
  // price after every discount.
  const tcsBase = Math.max(0, itemsKept - (order.moneyRulesVersion >= 3 ? retailerFundedKept : discountKept));
  const reimbursement = platformFundedKept + gstTopUpKept;
  const tcs = computeTcs(tcsBase, order.tcsRateBpSnap);

  const gross = order.grandTotalPaise;
  const salesGross = Math.max(0, gross - feesWithheld - returnedItems + reimbursement);
  const tdsRateBp = order.tds?.rateBp ?? 0;
  const tdsBase = tdsRateBp === 0 ? 0 : order.tds?.base === 'gross' ? salesGross : tcsBase;
  const tds = computeTcs(tdsBase, tdsRateBp);
  const net =
    gross -
    feesWithheld -
    returnedItems +
    reimbursement -
    order.storeCashHeldPaise -
    commission -
    commissionTax -
    tcs -
    tds -
    order.nonReturnRefundsPaise;

  return {
    grossPaise: gross,
    feesWithheldPaise: feesWithheld,
    returnedItemsPaise: returnedItems,
    reimbursementPaise: reimbursement,
    storeCashHeldPaise: order.storeCashHeldPaise,
    commissionPaise: commission,
    commissionTaxPaise: commissionTax,
    tcsPaise: tcs,
    tcsRateBpSnap: order.tcsRateBpSnap,
    tdsPaise: tds,
    tdsRateBpSnap: tdsRateBp,
    tdsBasePaise: tdsBase,
    salesTaxablePaise: tcsBase,
    salesGrossPaise: salesGross,
    refundsPaise: order.nonReturnRefundsPaise,
    netPaise: net,
  };
}

export const ZERO_SETTLEMENT: OrderSettlement = {
  grossPaise: 0,
  feesWithheldPaise: 0,
  returnedItemsPaise: 0,
  reimbursementPaise: 0,
  storeCashHeldPaise: 0,
  commissionPaise: 0,
  commissionTaxPaise: 0,
  tcsPaise: 0,
  tcsRateBpSnap: 0,
  tdsPaise: 0,
  tdsRateBpSnap: 0,
  tdsBasePaise: 0,
  salesTaxablePaise: 0,
  salesGrossPaise: 0,
  refundsPaise: 0,
  netPaise: 0,
};

/** Σ of order settlements, in bigint (a store's cycle can pass the 32-bit range). */
export type SettlementTotals = { [K in keyof OrderSettlement]: bigint };

export function sumSettlements(rows: readonly OrderSettlement[]): SettlementTotals {
  const total = Object.fromEntries(
    (Object.keys(ZERO_SETTLEMENT) as Array<keyof OrderSettlement>).map((k) => [k, 0n]),
  ) as SettlementTotals;
  for (const row of rows) {
    for (const k of Object.keys(total) as Array<keyof OrderSettlement>) total[k] += BigInt(row[k]);
  }
  return total;
}
