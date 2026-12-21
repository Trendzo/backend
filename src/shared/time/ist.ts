/**
 * India Standard Time (UTC+5:30, no daylight saving). Every GST date, return period and financial year is a date
 * on the Indian calendar: a sale at 00:30 on 1 April IST is still 31 March in UTC, and belongs to the new year.
 */
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** The calendar date in India for an instant: `{ year, month (1-12) }`. */
export function istYearMonth(at: Date): { year: number; month: number } {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return { year: ist.getUTCFullYear(), month: ist.getUTCMonth() + 1 };
}

/** The Indian financial year an instant falls in, as "2026-27". */
export function istFiscalYear(at: Date): string {
  const { year, month } = istYearMonth(at);
  const startYear = month >= 4 ? year : year - 1;
  return `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`;
}

/** `YYYY-MM-DD` of an instant on the Indian calendar. */
export function istDate(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/** [start, end) of an Indian calendar month `YYYY-MM`, as instants. */
export function istMonthRange(period: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period);
  if (!m) throw new Error('period must be YYYY-MM');
  const year = Number(m[1]);
  const monthIndex = Number(m[2]) - 1;
  return {
    start: new Date(Date.UTC(year, monthIndex, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(year, monthIndex + 1, 1) - IST_OFFSET_MS),
  };
}
