import { z } from 'zod';
import { EXPENSE_CATEGORIES } from '@/shared/purchases/bill-math.js';
import { isCalendarDate } from '@/shared/time/ist.js';

const date = z.string().refine(isCalendarDate, 'Use a real date, YYYY-MM-DD');
const paise = z.number().int().min(1).max(1_000_000_000_000);
const clientKey = z.string().min(8).max(100);
const method = z.enum(['cash', 'upi', 'bank', 'cheque']);
const reference = z.string().trim().max(100).nullable().optional();

const allocations = z
  .array(z.object({ billId: z.string().min(1), amountPaise: paise }).strict())
  .max(200)
  .refine((a) => new Set(a.map((x) => x.billId)).size === a.length, 'Name each bill once');

export const AllocationsBody = z.object({ allocations: allocations.optional() }).strict();

export const PaymentBody = z
  .object({
    supplierId: z.string().min(1),
    direction: z.enum(['out', 'in']).default('out'),
    amountPaise: paise,
    method,
    /** Cash taken from (or put into) the counter's drawer, rather than the safe or a pocket. */
    fromDrawer: z.boolean().default(false),
    reference,
    paidDate: date,
    allocations: allocations.optional(),
    clientKey,
  })
  .strict();

export const ExpenseBody = z
  .object({
    category: z.enum(EXPENSE_CATEGORIES),
    description: z.string().trim().min(1).max(300),
    amountPaise: paise,
    rateBp: z.number().int().min(0).max(4_000).optional(),
    expenseDate: date,
    supplierId: z.string().min(1).nullable().optional(),
    supplierBillNo: z.string().trim().min(1).max(50).nullable().optional(),
    attachmentId: z.string().min(1).nullable().optional(),
    paid: z.object({ method, fromDrawer: z.boolean().default(false), reference }).strict().optional(),
    clientKey,
  })
  .strict();

export const VoidBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

export const ListPaymentsQuery = z.object({
  supplierId: z.string().optional(),
  from: date.optional(),
  to: date.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
