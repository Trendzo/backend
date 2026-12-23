import { and, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { db } from '@/db/client.js';
import { websiteInquiries } from '@/db/schema/website-inquiries.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';
import type { ListInquiriesQuery, UpdateInquiryBody } from './inquiries.validators.js';

type Row = typeof websiteInquiries.$inferSelect;

/** ip_hash is internal (rate limiting); never sent to the admin UI. */
function present(r: Row) {
  const { ipHash: _ipHash, ...rest } = r;
  void _ipHash;
  return rest;
}

export async function listInquiries(args: { query: z.infer<typeof ListInquiriesQuery> }) {
  const { status, kind, q, limit, offset } = args.query;
  const conds: SQL[] = [];
  if (status) conds.push(eq(websiteInquiries.status, status));
  if (kind) conds.push(eq(websiteInquiries.kind, kind));
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, '\\$&')}%`;
    const match = or(
      ilike(websiteInquiries.name, like),
      ilike(websiteInquiries.email, like),
      ilike(websiteInquiries.phone, like),
      ilike(websiteInquiries.message, like),
    );
    if (match) conds.push(match);
  }
  const where = conds.length ? and(...conds) : undefined;

  const [items, counts] = await Promise.all([
    db
      .select()
      .from(websiteInquiries)
      .where(where)
      .orderBy(desc(websiteInquiries.createdAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ status: websiteInquiries.status, n: sql<number>`count(*)::int` })
      .from(websiteInquiries)
      .groupBy(websiteInquiries.status),
  ]);
  const byStatus = Object.fromEntries(counts.map((c) => [c.status, c.n]));
  return ok({ items: items.map(present), counts: byStatus });
}

export async function newInquiryCount() {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(websiteInquiries)
    .where(eq(websiteInquiries.status, 'new'));
  return ok({ new: row?.n ?? 0 });
}

export async function updateInquiry(args: {
  id: string;
  body: z.infer<typeof UpdateInquiryBody>;
  auth: AccessTokenPayload;
}) {
  const { id, body, auth } = args;
  const [row] = await db
    .update(websiteInquiries)
    .set({
      ...(body.status !== undefined && { status: body.status }),
      ...(body.adminNote !== undefined && { adminNote: body.adminNote }),
      handledByAdminId: auth.sub,
      updatedAt: new Date(),
    })
    .where(eq(websiteInquiries.id, id))
    .returning();
  if (!row) throw new AppError(404, ErrorCode.NotFound, 'Inquiry not found');
  return ok(present(row));
}
