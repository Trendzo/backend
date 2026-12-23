import { eq } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { adminAccounts } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { newId } from '@/shared/ids.js';
import type { HardwareKeyChallengeBody } from './access.validators.js';

export async function hardwareKeyChallenge(input: {
  body: z.infer<typeof HardwareKeyChallengeBody>;
}) {
  // In production this would initiate a FIDO2 / WebAuthn challenge.
  // For MVP: always succeeds after simulated 800 ms (frontend already shows the UX).
  const admin = await db.query.adminAccounts.findFirst({
    where: eq(adminAccounts.id, input.body.adminId),
  });
  if (!admin || admin.status !== 'active') {
    throw new AppError(404, ErrorCode.NotFound, 'Admin account not found');
  }
  return ok({ challengeId: newId('hwk'), expiresInMs: 30_000 });
}
