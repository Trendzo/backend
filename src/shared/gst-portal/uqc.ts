/**
 * The unit quantity code (UQC) the HSN summary of a return is stated in. A listing may override it;
 * otherwise the HSN chapter decides. The one definition of that default, for new invoice lines and
 * for lines written before the column existed.
 */
export const UQC_CODES = ['PCS', 'PRS', 'NOS', 'SET', 'MTR', 'KGS', 'BOX', 'PAC', 'DOZ', 'OTH'] as const;
export type Uqc = (typeof UQC_CODES)[number];

export function defaultUqc(hsn: string | null): Uqc {
  // Chapter 64 is footwear, which is counted in pairs.
  return hsn?.startsWith('64') ? 'PRS' : 'PCS';
}
