import { z } from 'zod';

export const IdParam = z.object({ id: z.string() });

export const LimitQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const MonthParam = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'period must be YYYY-MM') });
export const MonthQuery = MonthParam;
export const QuarterQuery = z.object({ period: z.string().regex(/^\d{4}-Q[1-4]$/, 'period must be YYYY-Qn') });
