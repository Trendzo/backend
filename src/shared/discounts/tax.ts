/** TCS withheld per transaction. Caller multiplies by `tcsRateBp / 10000`. */
export function tcsWithheld(taxBasePaise: number, tcsRateBp: number): number {
  if (taxBasePaise <= 0 || tcsRateBp <= 0) return 0;
  return Math.floor((taxBasePaise * tcsRateBp) / 10000);
}
