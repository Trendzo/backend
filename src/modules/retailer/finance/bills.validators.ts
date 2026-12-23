import { z } from 'zod';
import { EXPENSE_CATEGORIES } from '@/shared/purchases/bill-math.js';
import { isCalendarDate } from '@/shared/time/ist.js';

const date = z.string().refine(isCalendarDate, 'Use a real date, YYYY-MM-DD');
const paise = z.number().int().min(0).max(1_000_000_000_000);
/** Makes a retried request return what the first one created. */
const clientKey = z.string().min(8).max(100);

const BillLine = z
  .object({
    variantId: z.string().min(1).nullable().optional(),
    expenseCategory: z.enum(EXPENSE_CATEGORIES).nullable().optional(),
    description: z.string().trim().min(1).max(300),
    hsn: z.string().regex(/^\d{2,8}$/).nullable().optional(),
    qty: z.number().int().min(1).max(1_000_000),
    unitCostPaise: paise,
    discountPaise: paise.optional(),
    /** Absent or null: not entered yet (a draft only). */
    rateBp: z.number().int().min(0).max(4_000).nullable().optional(),
    cessPaise: paise.optional(),
    itcStatus: z.enum(['eligible', 'ineligible', 'deferred']).optional(),
  })
  .strict()
  .refine((l) => Boolean(l.variantId) !== Boolean(l.expenseCategory), 'A line needs a product or an expense category, not both')
  .refine((l) => l.qty * l.unitCostPaise <= 1_000_000_000_000, 'Line amount is too large');

export const SaveBillBody = z
  .object({
    supplierId: z.string().min(1).nullable().optional(),
    supplierBillNo: z.string().trim().min(1).max(50).nullable().optional(),
    billDate: date.nullable().optional(),
    dueDate: date.nullable().optional(),
    reverseCharge: z.boolean().default(false),
    /** The total printed on the bill, when it differs from the lines by round-off. */
    statedTotalPaise: paise.optional(),
    attachmentId: z.string().min(1).nullable().optional(),
    note: z.string().trim().max(500).nullable().optional(),
    lines: z.array(BillLine).max(500).default([]),
  })
  .strict();
export const CreateBillBody = SaveBillBody.extend({ clientKey });

export const ListBillsQuery = z.object({
  status: z.enum(['draft', 'posted', 'reversed', 'voided', 'cancelled']).optional(),
  supplierId: z.string().optional(),
  type: z.enum(['goods', 'expense']).optional(),
  from: date.optional(),
  to: date.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const ReturnBody = z
  .object({
    returnDate: date,
    supplierNoteNo: z.string().trim().min(1).max(50).optional(),
    supplierNoteDate: date.optional(),
    reason: z.string().trim().max(300).optional(),
    clientKey,
    lines: z
      .array(z.object({ billLineId: z.string().min(1), qty: z.number().int().min(1) }).strict())
      .min(1)
      .max(500)
      .refine((ls) => new Set(ls.map((l) => l.billLineId)).size === ls.length, 'Name each line once'),
  })
  .strict();
