import { createHmac } from 'node:crypto';
import { and, eq, gte, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { websiteInquiries } from '@/db/schema/website-inquiries.js';
import { env } from '@/config/env.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import type { CreateInquiryInput } from './inquiries.validators.js';

/** One IP may send this many messages per hour. The table is the counter: no extra infra. */
const MAX_PER_IP_PER_HOUR = 8;

const hashIp = (ip: string) =>
  createHmac('sha256', env.JWT_ACCESS_SECRET).update(ip).digest('hex').slice(0, 32);

export async function createInquiry(args: { body: CreateInquiryInput; ip: string }) {
  const { body, ip } = args;
  // Pretend success to bots so they do not retry; nothing is stored.
  if (body.website) return ok({ received: true });

  const ipHash = hashIp(ip || 'unknown');
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const [recent] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(websiteInquiries)
    .where(and(eq(websiteInquiries.ipHash, ipHash), gte(websiteInquiries.createdAt, since)));
  if ((recent?.n ?? 0) >= MAX_PER_IP_PER_HOUR) {
    throw new AppError(429, ErrorCode.RateLimited, 'Too many messages. Please try again later.');
  }

  const details = Object.fromEntries(Object.entries(body.details ?? {}).filter(([, v]) => v)) as Record<
    string,
    string
  >;
  const id = newId(IdPrefix.WebsiteInquiry);
  await db.insert(websiteInquiries).values({
    id,
    kind: body.kind,
    name: body.name,
    email: body.email,
    phone: body.phone || null,
    topic: body.topic || null,
    message: body.message,
    details,
    ipHash,
  });
  return ok({ received: true, id });
}
