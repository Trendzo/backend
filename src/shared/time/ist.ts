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

/** [start, end) of the Indian financial year (April to March) an instant falls in. */
export function istFiscalYearRange(at: Date): { start: Date; end: Date } {
  const { year, month } = istYearMonth(at);
  const startYear = month >= 4 ? year : year - 1;
  return {
    start: new Date(Date.UTC(startYear, 3, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(startYear + 1, 3, 1) - IST_OFFSET_MS),
  };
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

/** `YYYY-MM-DD` that is a real date on the calendar (2026-02-31 and 2026-13-01 are not). */
export function isCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/** [start, end) of an Indian calendar day `YYYY-MM-DD`, as instants. */
export function istDayRange(date: string): { start: Date; end: Date } {
  if (!isCalendarDate(date)) throw new Error('date must be a real YYYY-MM-DD');
  const start = new Date(new Date(`${date}T00:00:00.000Z`).getTime() - IST_OFFSET_MS);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

export type ReturnPeriod = {
  start: Date;
  end: Date;
  /** The portal's `fp`: MMYYYY of the month, or of the quarter's last month. */
  fp: string;
  filingType: 'M' | 'Q';
};

/** `YYYY-MM`, or `YYYY-Qn` where YYYY is the FY's first year and Q1 is April–June (so `2026-Q4` is Jan–Mar 2027). */
export const RETURN_PERIOD_RE = /^(\d{4})-(0[1-9]|1[0-2]|Q[1-4])$/;

export function parseReturnPeriod(period: string): ReturnPeriod {
  const m = RETURN_PERIOD_RE.exec(period);
  if (!m) throw new Error('period must be YYYY-MM or YYYY-Qn');
  const year = Number(m[1]);
  const part = m[2]!;
  const quarter = part.startsWith('Q');
  const firstMonthIndex = quarter ? (Number(part[1]) - 1) * 3 + 3 : Number(part) - 1;
  const months = quarter ? 3 : 1;
  const lastMonth = new Date(Date.UTC(year, firstMonthIndex + months - 1, 1));
  return {
    start: new Date(Date.UTC(year, firstMonthIndex, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(year, firstMonthIndex + months, 1) - IST_OFFSET_MS),
    fp: `${String(lastMonth.getUTCMonth() + 1).padStart(2, '0')}${lastMonth.getUTCFullYear()}`,
    filingType: quarter ? 'Q' : 'M',
  };
}
