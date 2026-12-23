import { and, eq } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { suppliers } from '@/db/schema/index.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError } from '@/shared/errors/app-error.js';
import { decide, importGstr2b, portalLine, reconciliation, setFiled } from '@/shared/gst-recon/service.js';
import { ok } from '@/shared/http/envelope.js';
import { storeIdOf } from '@/shared/retailer/store-scope.js';
import { assertNotTruncated } from '@/shared/uploads/limits.js';
import { createBill } from './bills.controller.js';
import { createSupplier } from './suppliers.controller.js';

type Auth = AccessTokenPayload;
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month, YYYY-MM');
export const ImportQuery = z.object({ period: month.optional(), own: z.literal('true').optional() });
export const FiledBody = z.object({ period: month, filed: z.boolean() }).strict();
export const PeriodQuery = z.object({ period: month });
const kind = z.enum(['purchase_bill', 'purchase_return', 'commission_invoice', 'commission_note']);
export const DecisionBody = z
  .object({
    lineKey: z.string().min(10).max(200),
    link: z.object({ kind, id: z.string().min(1) }).strict().nullable().default(null),
    claim: z.enum(['portal', 'books', 'ineligible', 'deferred']).nullable().default(null),
    note: z.string().trim().max(500).nullable().default(null),
  })
  .strict();
export const DraftBody = z.object({ lineKey: z.string().min(10).max(200) }).strict();

const MAX_FILE = 5 * 1024 * 1024;

export async function upload(input: { auth: Auth; req: FastifyRequest; query: z.infer<typeof ImportQuery> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const part = await input.req.file({ limits: { fileSize: MAX_FILE } });
  if (!part) throw AppError.validation('No file in request: send multipart/form-data with a `file` field');
  const file = await part.toBuffer();
  assertNotTruncated(part.file.truncated);
  // By content, not by name: a spreadsheet is a zip, anything else is read as JSON.
  const source = file.subarray(0, 2).toString('latin1') === 'PK' ? 'xlsx' : 'json';
  const confirmedOwn = input.query.own === 'true';
  return ok(await importGstr2b({ storeId, actor: input.auth, file, source, period: input.query.period, confirmedOwn }));
}

export async function read(input: { auth: Auth; query: z.infer<typeof PeriodQuery> }) {
  return ok(await reconciliation(await storeIdOf(input.auth.sub), input.query.period));
}

export async function saveDecision(input: { auth: Auth; body: z.infer<typeof DecisionBody> }) {
  await decide({ storeId: await storeIdOf(input.auth.sub), actor: input.auth, ...input.body });
  return ok({ lineKey: input.body.lineKey });
}

export async function markFiled(input: { auth: Auth; body: z.infer<typeof FiledBody> }) {
  await setFiled({ storeId: await storeIdOf(input.auth.sub), actor: input.auth, ...input.body });
  return ok(input.body);
}

const rupees = (paise: number) => (paise / 100).toFixed(2);

/**
 * A header-only draft for a document the supplier reported and the store has not entered. The statement names
 * no products, so none are invented: the retailer adds the lines from the paper bill.
 */
export async function draftFromLine(input: { auth: Auth; body: z.infer<typeof DraftBody> }) {
  const storeId = await storeIdOf(input.auth.sub);
  const line = await portalLine(storeId, input.body.lineKey);
  const found = await db.query.suppliers.findFirst({ where: and(eq(suppliers.storeId, storeId), eq(suppliers.gstin, line.ctin)) });
  const supplierId =
    found?.id ?? (await createSupplier({ auth: input.auth, body: { name: line.tradeName || line.ctin, gstin: line.ctin } })).data.id;
  return createBill({
    auth: input.auth,
    body: {
      clientKey: `2b-${randomUUID()}`,
      supplierId,
      supplierBillNo: line.docNo.slice(0, 50),
      billDate: line.docDate,
      reverseCharge: line.reverseCharge,
      note: `From GSTR-2B: taxable ${rupees(line.taxablePaise)}, IGST ${rupees(line.igstPaise)}, CGST ${rupees(line.cgstPaise)}, SGST ${rupees(line.sgstPaise)}`,
      lines: [],
    },
  });
}
