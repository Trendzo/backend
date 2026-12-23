import { desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { earlyDisbursementRequests, retailerAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { newId } from '@/shared/ids.js';
import { defaultVerifiedBankAccountId } from '@/shared/settlement/early-disbursement.js';
import { previewCycle } from '@/shared/settlement/run-cycle.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import type { CreateRequestBody } from './early-disbursement.validators.js';

type Auth = AccessTokenPayload;

async function getStoreId(retailerId: string): Promise<string> {
  const retailer = await db.query.retailerAccounts.findFirst({
    where: eq(retailerAccounts.id, retailerId),
  });
  if (!retailer?.storeId) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  return retailer.storeId;
}

function shapeRequest(
  r: typeof earlyDisbursementRequests.$inferSelect,
  storeName?: string,
) {
  return {
    id: r.id,
    storeId: r.storeId,
    storeName: storeName ?? r.storeId,
    amountPaise: r.amountPaise,
    reason: r.reason,
    status: r.status,
    requestedAt: r.requestedAt.toISOString(),
    decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
    decisionNote: r.decisionNote,
  };
}

export async function listRequests(input: { auth: Auth }) {
  const storeId = await getStoreId(input.auth.sub);

  const rows = await db.query.earlyDisbursementRequests.findMany({
    where: eq(earlyDisbursementRequests.storeId, storeId),
    orderBy: desc(earlyDisbursementRequests.requestedAt),
    with: { store: true },
  });

  return ok(rows.map((r) => shapeRequest(r, r.store?.legalName)));
}

export async function createRequest(input: {
  auth: Auth;
  body: z.infer<typeof CreateRequestBody>;
}) {
  const { auth, body } = input;
  const storeId = await getStoreId(auth.sub);

  // Ask only for what could be paid: the figure the retailer sees as "upcoming" is the cap.
  const eligible = await previewCycle({ storeId, cutoff: new Date() });
  if (eligible.orderCount === 0 || BigInt(body.amountPaise) > eligible.netPaise) {
    throw new AppError(
      422,
      ErrorCode.ValidationError,
      `You can request at most ${eligible.netPaise > 0n ? eligible.netPaise.toString() : '0'} paise right now`,
    );
  }
  await defaultVerifiedBankAccountId(db, storeId);

  const id = newId('edr');
  try {
    await db.insert(earlyDisbursementRequests).values({
      id,
      storeId,
      amountPaise: body.amountPaise,
      reason: body.reason,
    });
  } catch (err) {
    // The partial unique index allows one open request per store, even under a double submit.
    if ((err as { code?: string }).code === '23505') {
      throw new AppError(409, ErrorCode.InvalidState, 'An early disbursement request is already open');
    }
    throw err;
  }

  return ok({ id, status: 'pending' });
}
