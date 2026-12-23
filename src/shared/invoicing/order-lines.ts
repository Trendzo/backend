/**
 * An order item as an invoice line. The only place that knows how an order's stored money becomes
 * the figures a GST invoice carries.
 *
 * Rules 3 orders: the seller's discount is exactly the part the retailer funded, and the line's tax is
 * the tax the customer was charged plus the GST top-up ClosetX pays (both stored at checkout), so the
 * invoice repeats checkout's numbers instead of recomputing them.
 * Earlier orders: every discount lowered the taxable value, and the tax is the stored allocation.
 */
import type { orderItems, orders } from '@/db/schema/index.js';
import type { InvoiceLineDraft } from './insert-invoice.js';

type OrderRow = Pick<typeof orders.$inferSelect, 'moneyRulesVersion' | 'taxSplitKind'>;
type ItemRow = typeof orderItems.$inferSelect;

export const orderItemDiscountPaise = (li: ItemRow) =>
  li.retailerPromoAllocPaise + li.platformPromoAllocPaise + li.couponAllocPaise + li.pointsAllocPaise;

export function orderItemInvoiceLine(order: OrderRow, li: ItemRow): InvoiceLineDraft {
  const rules3 = order.moneyRulesVersion >= 3;
  const sellerDiscount = Math.min(li.lineSubtotalPaise, rules3 ? li.retailerFundedAllocPaise : orderItemDiscountPaise(li));
  const tax = li.gstAllocPaise + (rules3 ? li.gstTopUpAllocPaise : 0);
  const intra = order.taxSplitKind === 'intra_state';
  const cgst = intra ? Math.floor(tax / 2) : 0;
  return {
    orderItemId: li.id,
    description: `${li.listingNameSnap} (${li.attributesLabelSnap})`,
    hsn: li.hsnSnap,
    qty: li.qty,
    unitPricePaise: li.unitPricePaise,
    grossPaise: li.lineSubtotalPaise,
    discountPaise: sellerDiscount,
    gstRateBp: li.gstRateBp,
    cgstPaise: cgst,
    sgstPaise: intra ? tax - cgst : 0,
    igstPaise: intra ? 0 : tax,
  };
}

/** What ClosetX pays the seller on one item: its own discount and (rules 3) the GST on it. */
export function orderItemPlatformFundedPaise(order: Pick<typeof orders.$inferSelect, 'moneyRulesVersion'>, li: ItemRow): number {
  if (order.moneyRulesVersion < 3) return 0;
  return Math.max(0, orderItemDiscountPaise(li) - li.retailerFundedAllocPaise) + li.gstTopUpAllocPaise;
}
