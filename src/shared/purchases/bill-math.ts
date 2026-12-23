/** A supplier's bill in paise: what each line is taxed, and what the store owes. Pure. */
import { AppError } from '@/shared/errors/app-error.js';
import { lineGst, type TaxSplit } from '@/shared/money/gst.js';

export const EXPENSE_CATEGORIES = [
  'rent', 'utilities', 'salaries', 'freight', 'packaging', 'repairs', 'marketing', 'supplies', 'fees', 'other',
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];
export type ItcStatus = 'eligible' | 'ineligible' | 'deferred';

export type BillLineInput = {
  variantId?: string | null | undefined;
  expenseCategory?: ExpenseCategory | null | undefined;
  description: string;
  hsn?: string | null | undefined;
  qty: number;
  unitCostPaise: number;
  discountPaise?: number | undefined;
  rateBp?: number | null | undefined;
  cessPaise?: number | undefined;
  itcStatus?: ItcStatus | undefined;
};

export type BillContext = {
  split: TaxSplit;
  /** The supplier is GST registered, so their bill may charge tax. */
  supplierRegistered: boolean;
  reverseCharge: boolean;
  /** A composition dealer cannot claim input tax credit on anything. */
  composition: boolean;
};

export function computeBillLine(line: BillLineInput, ctx: BillContext) {
  const discountPaise = line.discountPaise ?? 0;
  const taxablePaise = line.qty * line.unitCostPaise - discountPaise;
  if (taxablePaise < 0) throw AppError.validation(`Discount is more than the line amount: ${line.description}`);
  const rateBp = line.rateBp ?? 0; // for the arithmetic; an unentered rate is stored as such
  const cessPaise = line.cessPaise ?? 0;
  if ((rateBp > 0 || cessPaise > 0) && !ctx.supplierRegistered && !ctx.reverseCharge) {
    throw AppError.validation('A supplier without a GSTIN cannot charge GST: set the rate to 0, or mark reverse charge');
  }
  const gst = lineGst(taxablePaise, rateBp, ctx.split);
  return {
    variantId: line.variantId ?? null,
    expenseCategory: line.expenseCategory ?? null,
    description: line.description,
    hsn: line.hsn ?? null,
    qty: line.qty,
    unitCostPaise: line.unitCostPaise,
    discountPaise,
    taxablePaise,
    rateBp: line.rateBp ?? null,
    cgstPaise: gst.cgstPaise,
    sgstPaise: gst.sgstPaise,
    igstPaise: gst.igstPaise,
    cessPaise,
    itcStatus: ctx.composition ? ('ineligible' as const) : (line.itcStatus ?? 'eligible'),
  };
}

export type TaxAmounts = {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
};
export const TAX_AMOUNT_KEYS = ['taxablePaise', 'cgstPaise', 'sgstPaise', 'igstPaise', 'cessPaise'] as const;

export const sumAmounts = (rows: readonly TaxAmounts[]): TaxAmounts => {
  const out: TaxAmounts = { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 };
  for (const r of rows) for (const k of TAX_AMOUNT_KEYS) out[k] += r[k];
  return out;
};

export const grossOf = (a: TaxAmounts) => a.taxablePaise + a.cgstPaise + a.sgstPaise + a.igstPaise + a.cessPaise;

/** What a line cost the store: tax it cannot reclaim is part of the price of the goods. */
export const lineCostPaise = (l: TaxAmounts & { itcStatus: ItcStatus }) =>
  l.itcStatus === 'ineligible' ? grossOf(l) : l.taxablePaise;

/**
 * The header. `statedTotalPaise` is the total printed on the supplier's bill; the difference from the computed
 * total is round-off, which GST bills keep within a rupee.
 */
export function computeBillTotals(lines: readonly TaxAmounts[], reverseCharge: boolean, statedTotalPaise?: number) {
  const sums = sumAmounts(lines);
  const gross = grossOf(sums);
  const roundOffPaise = statedTotalPaise === undefined ? 0 : statedTotalPaise - gross;
  if (Math.abs(roundOffPaise) > 100) {
    throw AppError.validation(
      `The bill total differs from its lines by more than a rupee (lines add up to ${(gross / 100).toFixed(2)})`,
    );
  }
  const totalPaise = gross + roundOffPaise;
  return {
    ...sums,
    roundOffPaise,
    totalPaise,
    payablePaise: reverseCharge ? sums.taxablePaise + roundOffPaise : totalPaise,
  };
}

/** A supplier bill number as compared for duplicates and matching: letters and digits, upper case. */
export const normalizeBillNo = (no: string) => no.toUpperCase().replace(/[^0-9A-Z]/g, '');
