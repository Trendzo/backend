/**
 * Referral codes: random, short, unambiguous to read out loud (no 0/O, 1/I), unique by an index.
 *
 * The old code was a slice of the consumer id, which two ids can share, and a consumer created through any
 * other path had none. `insertConsumer` retries only a collision on the referral-code index; a phone or
 * email collision is the caller's to handle.
 */
import { randomInt } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { db as Db } from '@/db/client.js';
import { consumers } from '@/db/schema/index.js';
import { isUniqueViolation } from '@/shared/db/errors.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_BODY_LENGTH = 8;
const ATTEMPTS = 6;
const INDEX_NAME = 'consumers_referral_code_idx';

export function newReferralCode(): string {
  let body = '';
  for (let i = 0; i < CODE_BODY_LENGTH; i++) body += ALPHABET[randomInt(ALPHABET.length)];
  return `CX${body}`;
}

/** True when this unique violation is the referral-code index (not phone, email or id). */
function isReferralCodeCollision(err: unknown): boolean {
  if (!isUniqueViolation(err)) return false;
  const e = err as { constraint?: string; constraint_name?: string; cause?: { constraint?: string; constraint_name?: string } };
  const name = e.constraint ?? e.constraint_name ?? e.cause?.constraint ?? e.cause?.constraint_name;
  return name === INDEX_NAME;
}

/** Either the database or an open transaction; each attempt runs in its own (nested) transaction so a collision rolls back to a savepoint, not the caller's whole transaction. */
type Database = Pick<typeof Db, 'transaction'>;

export async function insertConsumer(
  database: Database,
  values: Omit<typeof consumers.$inferInsert, 'referralCode'>,
): Promise<typeof consumers.$inferSelect> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      return await database.transaction(async (tx) => {
        const [row] = await tx.insert(consumers).values({ ...values, referralCode: newReferralCode() }).returning();
        return row!;
      });
    } catch (err) {
      if (!isReferralCodeCollision(err)) throw err;
    }
  }
  throw new Error('Could not allocate a unique referral code');
}

/** Give a consumer who has none a code (accounts created before codes were random, or by a seed). */
export async function ensureReferralCode(database: Database, consumerId: string): Promise<string | null> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    try {
      return await database.transaction(async (tx) => {
        const [row] = await tx
          .update(consumers)
          .set({ referralCode: newReferralCode() })
          .where(and(eq(consumers.id, consumerId), isNull(consumers.referralCode)))
          .returning({ code: consumers.referralCode });
        return row?.code ?? null;
      });
    } catch (err) {
      if (!isReferralCodeCollision(err)) throw err;
    }
  }
  throw new Error('Could not allocate a unique referral code');
}
