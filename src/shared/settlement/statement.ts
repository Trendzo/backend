/**
 * §18 — Monthly billing statement close.
 *
 * For each store with anything on its account, store the netted statement of the month (`retailer-statement.ts`)
 * beside the month's payout roll-ups. Idempotent on (storeId, period) via the unique index.
 */
import { and, eq, gte, lt, notInArray } from 'drizzle-orm';
import { sellerIdentity } from '@/shared/store/seller-identity.js';
import { db } from '@/db/client.js';
import { billingStatements, orders, payouts, retailerStores } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { getPlatformEntity } from '@/shared/platform-entity.js';
import { getSignedReadUrl, isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import { buildRetailerStatement, type RetailerStatement } from './retailer-statement.js';
import { lockStorePayouts } from './run-cycle.js';
import { renderStatementPdf } from './statement-pdf.js';

export type CloseResult = {
  period: string;
  statements: Array<{
    storeId: string;
    statementId: string;
    alreadyExisted: boolean;
    netPayoutPaise: bigint;
  }>;
};

/** Months are calendar months in IST (UTC+05:30), where the retailers and the books live. */
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export function istMonthBounds(period: string): { start: Date; end: Date } {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  const month = match ? Number(match[2]) : 0;
  if (!match || month < 1 || month > 12) {
    throw new AppError(422, ErrorCode.ValidationError, 'period must be YYYY-MM');
  }
  const year = Number(match[1]);
  return {
    start: new Date(Date.UTC(year, month - 1, 1) - IST_OFFSET_MS),
    end: new Date(Date.UTC(year, month, 1) - IST_OFFSET_MS),
  };
}

/** Payouts that did not (or will not) move money never belong on a statement. */
const DEAD_PAYOUT_STATUSES = ['failed', 'superseded', 'cancelled'] as const;

/**
 * Close a finished month: one immutable statement per store with the netted account (`retailer-statement.ts`)
 * and the month's payout roll-ups. A statement that is already closed is returned untouched; correcting one
 * is a deliberate, audited act, not a re-run.
 */
export async function runMonthlyClose(input: {
  period: string;
  actor: Pick<AccessTokenPayload, 'kind' | 'sub'>;
}): Promise<CloseResult> {
  const { start: periodStart, end: periodEnd } = istMonthBounds(input.period);
  // A month closed early would lose the rest of its movements into next month's "earlier changes".
  if (periodEnd.getTime() > Date.now()) {
    throw new AppError(409, ErrorCode.InvalidState, `${input.period} has not ended yet, so it cannot be closed`);
  }

  // A store with sales but no payout this month still has an account balance to state.
  const sellers = await db.selectDistinct({ id: orders.storeId }).from(orders).where(eq(orders.status, 'closed'));
  const paid = await db.selectDistinct({ id: payouts.storeId }).from(payouts);
  const statements: CloseResult['statements'] = [];

  for (const storeId of new Set([...sellers, ...paid].map((r) => r.id))) {
    const store = await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, storeId) });
    if (!store) continue;

    const result = await db.transaction(async (tx) => {
      // The statement is several reads; no payout run may move an order between them.
      await lockStorePayouts(tx, storeId);
      const [existing] = await tx
        .select()
        .from(billingStatements)
        .where(and(eq(billingStatements.storeId, storeId), eq(billingStatements.period, input.period)))
        .limit(1);
      // Closed statements are immutable.
      if (existing?.status === 'closed') return { id: existing.id, alreadyExisted: true, net: existing.netPayoutPaise };

      const cyclePayouts = await tx
        .select()
        .from(payouts)
        .where(
          and(
            eq(payouts.storeId, storeId),
            gte(payouts.cycleEnd, periodStart),
            lt(payouts.cycleEnd, periodEnd),
            notInArray(payouts.status, [...DEAD_PAYOUT_STATUSES]),
          ),
        );
      const statement = await buildRetailerStatement(tx, { storeId, period: input.period });
      const quiet = statement.lines.length === 0 && statement.openingPaise === 0 && statement.closingPaise === 0;
      if (quiet && cyclePayouts.length === 0) return null;

      const sum = (pick: (p: (typeof cyclePayouts)[number]) => bigint) => cyclePayouts.reduce((a, p) => a + pick(p), 0n);
      const figures = {
        commissionPaise: sum((p) => p.commissionPaise),
        commissionTaxPaise: sum((p) => p.commissionTaxPaise),
        addOnFeesPaise: sum((p) => p.feesWithheldPaise),
        tcsPaise: sum((p) => p.tcsPaise),
        disputeLiabilitiesPaise: sum((p) => p.disputeLiabilitiesPaise),
        adjustmentsPaise: sum((p) => p.adjustmentsPaise),
        netPayoutPaise: sum((p) => p.netPaise),
      };
      const values = {
        ...figures,
        statement,
        closingPaise: BigInt(statement.closingPaise),
        status: 'closed' as const,
        closedAt: new Date(),
      };
      let id: string;
      if (existing) {
        id = existing.id;
        await tx.update(billingStatements).set(values).where(eq(billingStatements.id, id));
      } else {
        id = newId('bst');
        await tx
          .insert(billingStatements)
          .values({ id, storeId, legalEntityId: store.legalEntityId, period: input.period, ...values });
      }
      await recordAudit(
        {
          actor: input.actor,
          action: 'billing.statement_close',
          resourceKind: 'billing_statement',
          resourceId: id,
          after: { period: input.period, storeId, netPayoutPaise: Number(figures.netPayoutPaise) },
        },
        { tx },
      );
      return { id, alreadyExisted: false, net: figures.netPayoutPaise };
    });
    if (result) {
      statements.push({ storeId, statementId: result.id, alreadyExisted: result.alreadyExisted, netPayoutPaise: result.net });
    }
  }

  return { period: input.period, statements };
}

/**
 * A closed statement's PDF. Rendered from the stored snapshot the first time it is asked for and kept in
 * private storage; every call hands out a fresh short-lived link.
 */
export async function statementPdfUrl(row: typeof billingStatements.$inferSelect): Promise<string> {
  if (row.pdfKey) return getSignedReadUrl(row.pdfKey);
  // Statements closed before the netted statement existed carry only their original file.
  if (row.pdfUrl) return row.pdfUrl;
  if (!row.statement || !isStorageConfigured()) {
    throw new AppError(409, ErrorCode.InvalidState, 'Statement PDF not yet rendered');
  }
  const store = await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, row.storeId) });
  if (!store) throw new AppError(404, ErrorCode.NotFound, 'Store not found');
  const seller = sellerIdentity(store);
  const buffer = await renderStatementPdf({
    statement: row.statement as RetailerStatement,
    platform: getPlatformEntity(),
    seller: { legalName: seller.registeredName, gstin: seller.gstin, address: seller.address },
  });
  const up = await uploadObject(buffer, {
    folder: `billing-statements/${row.storeId}`,
    resourceType: 'raw',
    contentType: 'application/pdf',
    publicId: `STMT-${row.period}-${row.id}`,
    visibility: 'private',
  });
  await db.update(billingStatements).set({ pdfKey: up.publicId }).where(eq(billingStatements.id, row.id));
  return getSignedReadUrl(up.publicId);
}
