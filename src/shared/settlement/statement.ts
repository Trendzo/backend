/**
 * §18 — Monthly billing statement close.
 *
 * For each store that has payouts whose cycleEnd falls in the requested period (YYYY-MM),
 * aggregate the cycle rollups into a `billing_statements` row and render a PDF.
 * Idempotent on (storeId, period) via the unique index.
 */
import { sellerIdentity } from '@/shared/store/seller-identity.js';
import { and, count, eq, gte, inArray, lt, notInArray } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { billingStatements, payoutOrders, payouts, retailerStores } from '@/db/schema/index.js';
import { recordAudit } from '@/shared/audit.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import { renderInvoicePdf } from '@/shared/invoicing/pdf.js';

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
 * Close a month: one immutable statement per store, summed from that month's live payouts
 * (which are themselves sums of `payout_orders`). A statement that is already closed is
 * returned untouched; correcting one is a deliberate, audited act, not a re-run.
 */
export async function runMonthlyClose(input: {
  period: string;
  actor: Pick<AccessTokenPayload, 'kind' | 'sub'>;
}): Promise<CloseResult> {
  const { start: periodStart, end: periodEnd } = istMonthBounds(input.period);

  const payoutRows = await db
    .select()
    .from(payouts)
    .where(
      and(
        gte(payouts.cycleEnd, periodStart),
        lt(payouts.cycleEnd, periodEnd),
        notInArray(payouts.status, [...DEAD_PAYOUT_STATUSES]),
      ),
    );

  const byStore = new Map<string, typeof payoutRows>();
  for (const p of payoutRows) {
    const arr = byStore.get(p.storeId) ?? [];
    arr.push(p);
    byStore.set(p.storeId, arr);
  }

  const statements: CloseResult['statements'] = [];

  for (const [storeId, cyclePayouts] of byStore.entries()) {
    const store = await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, storeId) });
    if (!store) continue;

    const sum = (pick: (p: (typeof cyclePayouts)[number]) => bigint) =>
      cyclePayouts.reduce((a, p) => a + pick(p), 0n);
    const figures = {
      commissionPaise: sum((p) => p.commissionPaise),
      commissionTaxPaise: sum((p) => p.commissionTaxPaise),
      addOnFeesPaise: sum((p) => p.feesWithheldPaise),
      tcsPaise: sum((p) => p.tcsPaise),
      disputeLiabilitiesPaise: sum((p) => p.disputeLiabilitiesPaise),
      adjustmentsPaise: sum((p) => p.adjustmentsPaise),
      netPayoutPaise: sum((p) => p.netPaise),
    };
    const [orderCountRow] = await db
      .select({ n: count() })
      .from(payoutOrders)
      .where(inArray(payoutOrders.payoutId, cyclePayouts.map((p) => p.id)));

    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(billingStatements)
        .where(and(eq(billingStatements.storeId, storeId), eq(billingStatements.period, input.period)))
        .limit(1);
      // Closed statements are immutable.
      if (existing?.status === 'closed') return { id: existing.id, alreadyExisted: true, net: existing.netPayoutPaise };

      const values = { ...figures, status: 'closed' as const, closedAt: new Date() };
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
    statements.push({ storeId, statementId: result.id, alreadyExisted: result.alreadyExisted, netPayoutPaise: result.net });
    if (result.alreadyExisted) continue;

    // Render PDF (post-commit best-effort; Phase 5 moves rendering onto the outbox).
    setImmediate(() => {
      void renderAndUploadStatementPdf({
        statementId: result.id,
        period: input.period,
        store,
        ...figures,
        orderCount: orderCountRow?.n ?? 0,
      }).catch((err) => {
        console.error(`[settlement] statement PDF render failed for ${result.id}: ${(err as Error).message}`);
      });
    });
  }

  return { period: input.period, statements };
}

async function renderAndUploadStatementPdf(input: {
  statementId: string;
  period: string;
  store: typeof retailerStores.$inferSelect;
  commissionPaise: bigint;
  commissionTaxPaise: bigint;
  addOnFeesPaise: bigint;
  tcsPaise: bigint;
  disputeLiabilitiesPaise: bigint;
  adjustmentsPaise: bigint;
  netPayoutPaise: bigint;
  orderCount: number;
}): Promise<void> {
  if (!isStorageConfigured()) return;
  const n = (b: bigint) => Number(b);
  const seller = sellerIdentity(input.store);
  const buffer = await renderInvoicePdf({
    title: 'MONTHLY BILLING STATEMENT',
    number: `STMT-${input.period}-${input.store.id.slice(-6)}`,
    issuedAt: new Date(),
    store: {
      legalName: 'ClosetX',
      address: 'ClosetX Platform Services',
      gstin: 'PLATFORM-GSTIN',
      stateCode: seller.stateCode,
    },
    consumer: {
      name: seller.registeredName,
      billingAddress: seller.address,
      gstin: seller.gstin,
    },
    lines: [
      {
        description: `Commission (period ${input.period}, ${input.orderCount} settled orders)`,
        hsn: '9985',
        qty: 1,
        unitPricePaise: n(input.commissionPaise),
        gstRateBp: 1800,
        taxableValuePaise: n(input.commissionPaise),
        cgstPaise: 0,
        sgstPaise: 0,
        igstPaise: n(input.commissionTaxPaise),
        totalPaise: n(input.commissionPaise + input.commissionTaxPaise),
      },
    ],
    totals: {
      subtotalPaise: n(input.commissionPaise + input.addOnFeesPaise),
      discountPaise: 0,
      taxableValuePaise: n(input.commissionPaise + input.addOnFeesPaise),
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: n(input.commissionTaxPaise),
      tcsPaise: n(input.tcsPaise),
      grandTotalPaise: n(input.netPayoutPaise),
    },
    footer: `Net payout: ₹${(n(input.netPayoutPaise) / 100).toFixed(2)}. Dispute holds: ₹${(n(input.disputeLiabilitiesPaise) / 100).toFixed(2)}. Adjustments: ₹${(n(input.adjustmentsPaise) / 100).toFixed(2)}.`,
  });
  const up = await uploadObject(buffer, {
    folder: 'closetx/billing-statements',
    resourceType: 'raw',
    contentType: 'application/pdf',
    publicId: `STMT-${input.period}-${input.store.id.slice(-8)}`,
  });
  await db.update(billingStatements).set({ pdfUrl: up.url }).where(eq(billingStatements.id, input.statementId));
}

