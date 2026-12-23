/**
 * GST on one invoice line: the single place a line's tax is computed.
 *
 * Tax is rate × taxable value of THAT line, rounded to the nearest paisa (half up). Intra-state it is
 * charged as CGST and SGST at half the rate each, rounded separately, so the two halves of a line are
 * always equal. Checkout, invoices, credit notes and the GST reports all read these numbers; nothing
 * re-derives them from an order-level average.
 */
export type TaxSplit = 'intra_state' | 'inter_state';

export type LineGst = { cgstPaise: number; sgstPaise: number; igstPaise: number; totalPaise: number };

const NONE: LineGst = { cgstPaise: 0, sgstPaise: 0, igstPaise: 0, totalPaise: 0 };

/** round(numerator / denominator), halves rounded up. Inputs stay far below 2^53 (paise × basis points). */
const roundDiv = (numerator: number, denominator: number) =>
  Math.floor((numerator + denominator / 2) / denominator);

/** `rateBp` is the GST rate in basis points (1800 = 18%). */
export function lineGst(taxableValuePaise: number, rateBp: number, split: TaxSplit): LineGst {
  if (taxableValuePaise <= 0 || rateBp <= 0) return NONE;
  if (split === 'intra_state') {
    const half = roundDiv(taxableValuePaise * rateBp, 20_000);
    return { cgstPaise: half, sgstPaise: half, igstPaise: 0, totalPaise: half * 2 };
  }
  const igst = roundDiv(taxableValuePaise * rateBp, 10_000);
  return { cgstPaise: 0, sgstPaise: 0, igstPaise: igst, totalPaise: igst };
}

/** A tax rate in whole or fractional percent (5, 12, 2.5) as basis points. */
export const ratePctToBp = (ratePct: number) => Math.round(ratePct * 100);
