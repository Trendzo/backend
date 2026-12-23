/** Imports, the reconciliation of one month, and the retailer's decisions. */
import { createHash } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { gstr2bImports, itcDecisions, itcFiledMonths } from '@/db/schema/index.js';
import { recordAudit, type AuditParams } from '@/shared/audit.js';
import { violatesConstraint } from '@/shared/db/errors.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { parseGstr2bJson, parseGstr2bXlsx } from '@/shared/gst-portal/gstr2b.js';
import { newId } from '@/shared/ids.js';
import { loadGstFacts } from '@/shared/invoicing/gstr1.js';
import { loadStore } from '@/shared/purchases/bill-context.js';
import { tcsByGstin } from '@/shared/settlement/tcs-csv.js';
import { tdsDeductions } from '@/shared/settlement/tds-report.js';
import { isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import { istDate, istMonthRange } from '@/shared/time/ist.js';
import { loadBookDocs } from './books.js';
import { lineKey, reconcile, type Claim, type BookKind, type PortalLine, type ReconRow } from './match.js';
import { addHeads, buildWorksheet, claimOf, claimsFor, lastClaimPeriod, zeroHeads, type Claims } from './worksheet.js';

/** A composition dealer claims no input credit, so there is nothing to reconcile it for. */
async function creditStore(storeId: string) {
  const store = await loadStore(db, storeId);
  if (store.gstScheme === 'composition') {
    throw new AppError(409, ErrorCode.InvalidState, 'A composition dealer cannot claim input tax credit');
  }
  if (!store.gstin) throw new AppError(409, ErrorCode.InvalidState, 'Add the store GSTIN first');
  return { ...store, gstin: store.gstin };
}

export async function importGstr2b(input: {
  storeId: string;
  actor: AuditParams['actor'];
  file: Buffer;
  source: 'json' | 'xlsx';
  /** Needed when the file does not say its month. */
  period: string | undefined;
  /** The retailer says a file that names no GSTIN is this store's. */
  confirmedOwn: boolean;
}) {
  const store = await creditStore(input.storeId);
  const parsed = input.source === 'json' ? parseGstr2bJson(input.file.toString('utf8')) : await parseGstr2bXlsx(input.file);
  if (parsed.gstin && parsed.gstin !== store.gstin.toUpperCase()) {
    throw AppError.validation(`This statement is for GSTIN ${parsed.gstin}, not the store's`);
  }
  if (!parsed.gstin && !input.confirmedOwn) {
    throw AppError.validation(`The file does not say whose it is: confirm that it is the statement of ${store.gstin}`);
  }
  if (parsed.period && input.period && parsed.period !== input.period) {
    throw AppError.validation(`This statement is for ${parsed.period}, not ${input.period}`);
  }
  const period = parsed.period ?? input.period;
  if (!period) throw AppError.validation('Choose the month this statement is for');
  if (period > istDate(new Date()).slice(0, 7)) throw AppError.validation('That month has not happened yet');

  if (await filedMonth(input.storeId, period)) {
    throw new AppError(409, ErrorCode.InvalidState, `${period} is marked as filed, so its statement cannot be replaced`);
  }

  const sha256 = createHash('sha256').update(input.file).digest('hex');
  const current = () =>
    db.query.gstr2bImports.findFirst({
      where: and(eq(gstr2bImports.storeId, input.storeId), eq(gstr2bImports.period, period), isNull(gstr2bImports.supersededAt)),
      columns: { id: true, sha256: true },
    });
  const same = await current();
  if (same?.sha256 === sha256) return { id: same.id, period, documents: parsed.lines.length, skipped: parsed.skipped };

  if (!isStorageConfigured()) throw new AppError(503, ErrorCode.InternalError, 'File storage is not configured');
  const id = newId('gst2b');
  const stored = await uploadObject(input.file, {
    folder: `gstr2b/${input.storeId}`,
    publicId: `${id}.${input.source}`,
    resourceType: 'raw',
    contentType: input.source === 'json' ? 'application/json' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    visibility: 'private',
  });
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`gstr2b:${input.storeId}:${period}`}))`);
    await tx
      .update(gstr2bImports)
      .set({ supersededAt: new Date() })
      .where(and(eq(gstr2bImports.storeId, input.storeId), eq(gstr2bImports.period, period), isNull(gstr2bImports.supersededAt)));
    await tx.insert(gstr2bImports).values({
      id, storeId: input.storeId, period, source: input.source, fileKey: stored.publicId, sha256,
      lines: parsed.lines, skipped: parsed.skipped, importedBy: input.actor.sub,
    });
    await recordAudit(
      { actor: input.actor, action: 'gstr2b.import', resourceKind: 'gstr2b_import', resourceId: id, after: { period, documents: parsed.lines.length } },
      { tx },
    );
  });
  return { id, period, documents: parsed.lines.length, skipped: parsed.skipped };
}

async function current(storeId: string) {
  const imports = await db.query.gstr2bImports.findMany({
    where: and(eq(gstr2bImports.storeId, storeId), isNull(gstr2bImports.supersededAt)),
  });
  const lines: PortalLine[] = imports.flatMap((i) => i.lines.map((l) => ({ ...l, period: i.period, key: lineKey(l) })));
  return { imports, lines };
}

const filedMonth = (storeId: string, period: string) =>
  db.query.itcFiledMonths.findFirst({ where: and(eq(itcFiledMonths.storeId, storeId), eq(itcFiledMonths.period, period)) });

const filedMonths = (storeId: string) =>
  db.query.itcFiledMonths.findMany({ where: eq(itcFiledMonths.storeId, storeId), orderBy: asc(itcFiledMonths.period) });

const nextPeriod = (period: string) => istDate(istMonthRange(period).end).slice(0, 7);

/** The last day to claim credit for a document of a financial year (section 16(4)): 30 November after it. */
export const claimBy = (fiscalYear: string) => `${Number(fiscalYear.slice(0, 4)) + 1}-11-30`;

async function rows(storeId: string): Promise<{ rows: ReconRow[]; imports: Awaited<ReturnType<typeof current>>['imports'] }> {
  const [{ imports, lines }, docs, decisions] = await Promise.all([
    current(storeId),
    loadBookDocs(storeId),
    db.query.itcDecisions.findMany({ where: eq(itcDecisions.storeId, storeId) }),
  ]);
  return {
    imports,
    rows: reconcile(lines, docs, decisions.map((d) => ({ ...d, linkKind: d.linkKind as BookKind | null, claim: d.claim as Claim | null }))),
  };
}

/** Tax the store owes and may claim itself on purchases under reverse charge: these never appear in a 2B. */
async function reverseCharge(storeId: string, from: string, to: string) {
  const res = await db.execute(sql`
    SELECT l.itc_status = 'eligible' AS eligible, sum(sign * a.taxable_paise)::bigint AS taxable, sum(sign * a.igst_paise)::bigint AS igst,
           sum(sign * a.cgst_paise)::bigint AS cgst, sum(sign * a.sgst_paise)::bigint AS sgst, sum(sign * a.cess_paise)::bigint AS cess
    FROM (
      SELECT l.id AS line_id, 1 AS sign, l.taxable_paise, l.igst_paise, l.cgst_paise, l.sgst_paise, l.cess_paise
        FROM purchase_bill_lines l JOIN purchase_bills b ON b.id = l.bill_id
       WHERE b.store_id = ${storeId} AND b.reverse_charge AND b.status IN ('posted', 'reversed') AND b.bill_date BETWEEN ${from} AND ${to}
      UNION ALL
      SELECT rl.bill_line_id, -1, rl.taxable_paise, rl.igst_paise, rl.cgst_paise, rl.sgst_paise, rl.cess_paise
        FROM purchase_return_lines rl JOIN purchase_returns r ON r.id = rl.return_id JOIN purchase_bills b ON b.id = r.bill_id
       WHERE r.store_id = ${storeId} AND b.reverse_charge AND r.return_date BETWEEN ${from} AND ${to}
    ) a JOIN purchase_bill_lines l ON l.id = a.line_id
    GROUP BY 1`);
  const out = { liability: zeroHeads(), credit: zeroHeads() };
  for (const r of res.rows as Array<Record<string, string | boolean>>) {
    const heads = {
      taxablePaise: Number(r.taxable), igstPaise: Number(r.igst), cgstPaise: Number(r.cgst), sgstPaise: Number(r.sgst), cessPaise: Number(r.cess),
    };
    addHeads(out.liability, heads);
    if (r.eligible) addHeads(out.credit, heads);
  }
  return out;
}

export async function reconciliation(storeId: string, period: string) {
  const store = await creditStore(storeId);
  const { start, end } = istMonthRange(period);
  const from = istDate(start);
  const to = istDate(new Date(end.getTime() - 1));
  const all = await rows(storeId);
  const month = all.rows.filter((r) => (r.line ? r.line.period === period : r.doc!.docDate >= from && r.doc!.docDate <= to));
  /** Earlier months' credit still waiting on something, with the last date it can be claimed. */
  const carried = all.rows.filter((r) => {
    if (r.line) {
      const part = claimOf(r);
      if (r.line.period >= period || period > lastClaimPeriod(r.line.fiscalYear)) return false;
      return Object.values(addHeads(addHeads(zeroHeads(), part.pending), part.deferred)).some((v) => v !== 0);
    }
    return r.doc!.docDate < from && claimBy(r.doc!.fiscalYear) >= from;
  });

  const facts = await loadGstFacts({ scope: { kind: 'seller', storeId }, start, end });
  const outward = zeroHeads();
  let nilRatedPaise = 0;
  for (const f of facts) {
    if (f.rateBp === 0) nilRatedPaise += f.taxablePaise;
    else addHeads(outward, { ...f, cessPaise: 0 });
  }
  const [tcs, tds] = await Promise.all([tcsByGstin(period), tdsDeductions({ start, end, storeId })]);
  const filed = await filedMonths(storeId);
  const thisMonth = filed.find((f) => f.period === period);
  const earlier = filed.filter((f) => f.period < period).map((f) => f.claims as unknown as Claims);
  const claims = thisMonth ? (thisMonth.claims as unknown as Claims) : claimsFor(period, all.rows, earlier);
  const worksheet = thisMonth
    ? (thisMonth.worksheet as unknown as ReturnType<typeof buildWorksheet>)
    : buildWorksheet({ outward, nilRatedPaise, reverseCharge: await reverseCharge(storeId, from, to), rows: month, claims });
  // Months are filed one after another, from the first one a statement was uploaded for.
  const first = [...all.imports.map((i) => i.period), ...filed.map((f) => f.period)].sort()[0];
  const last = filed.at(-1)?.period;
  const due = last ? nextPeriod(last) : first;
  const withClaimBy = (r: ReconRow) => ({ ...r, claimBy: claimBy((r.line ?? r.doc!).fiscalYear) });
  return {
    period,
    imports: all.imports
      .filter((i) => i.period === period)
      .map((i) => ({ id: i.id, source: i.source, createdAt: i.createdAt.toISOString(), documents: i.lines.length, skipped: i.skipped })),
    rows: month.map(withClaimBy),
    carried: carried.map(withClaimBy),
    worksheet,
    claims,
    filed: thisMonth ? { at: thisMonth.filedAt.toISOString() } : null,
    /** The month that can be marked as filed next. */
    nextToFile: due ?? null,
    /** Credited to the cash ledger, not claimed in 3B. */
    cashLedgerCredits: {
      tcsPaise: tcs.filter((t) => t.gstin === store.gstin).reduce((n, t) => n + t.tcsPaise, 0),
      tdsPaise: tds.reduce((n, t) => n + t.tdsPaise, 0),
    },
  };
}

export async function decide(input: {
  storeId: string;
  actor: AuditParams['actor'];
  lineKey: string;
  link: { kind: BookKind; id: string } | null;
  claim: Claim | null;
  note: string | null;
}) {
  await creditStore(input.storeId);
  const [{ lines }, docs] = await Promise.all([current(input.storeId), loadBookDocs(input.storeId)]);
  if (!lines.some((l) => l.key === input.lineKey)) throw new AppError(404, ErrorCode.NotFound, 'That document is not in any current statement');
  if (input.link && !docs.some((d) => d.kind === input.link!.kind && d.id === input.link!.id)) {
    throw new AppError(404, ErrorCode.NotFound, 'Purchase document not found');
  }
  const values = { linkKind: input.link?.kind ?? null, linkId: input.link?.id ?? null, claim: input.claim, note: input.note };
  const where = and(eq(itcDecisions.storeId, input.storeId), eq(itcDecisions.lineKey, input.lineKey));
  await db
    .transaction(async (tx) => {
      if (!values.linkId && !values.claim && !values.note) await tx.delete(itcDecisions).where(where);
      else {
        await tx
          .insert(itcDecisions)
          .values({ storeId: input.storeId, lineKey: input.lineKey, ...values, decidedBy: input.actor.sub })
          .onConflictDoUpdate({
            target: [itcDecisions.storeId, itcDecisions.lineKey],
            set: { ...values, decidedBy: input.actor.sub, updatedAt: new Date() },
          });
      }
      await recordAudit(
        { actor: input.actor, action: 'itc.decide', resourceKind: 'itc_decision', resourceId: input.lineKey, after: values },
        { tx },
      );
    })
    .catch((err) => {
      if (violatesConstraint(err, 'itc_decisions_link_uq')) {
        throw new AppError(409, ErrorCode.InvalidState, 'That document is already linked to another line');
      }
      throw err;
    });
}

/**
 * Freeze a month once its 3B is filed: later months take only what it did not. In order, so a late document can
 * never be counted twice; reopening is allowed for the latest filed month only.
 */
export async function setFiled(input: { storeId: string; actor: AuditParams['actor']; period: string; filed: boolean }) {
  await creditStore(input.storeId);
  const view = input.filed ? await reconciliation(input.storeId, input.period) : null;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`itc-filing:${input.storeId}`}))`);
    const months = await tx.query.itcFiledMonths.findMany({ where: eq(itcFiledMonths.storeId, input.storeId), orderBy: asc(itcFiledMonths.period) });
    const last = months.at(-1)?.period;
    if (view) {
      if (view.filed) return;
      if (input.period >= istDate(new Date()).slice(0, 7)) throw AppError.validation('That month is not over yet');
      if (input.period !== view.nextToFile || (last && input.period !== nextPeriod(last))) {
        throw new AppError(409, ErrorCode.InvalidState, `Mark the months as filed in order; next is ${view.nextToFile ?? 'the first uploaded month'}`);
      }
      await tx.insert(itcFiledMonths).values({
        storeId: input.storeId, period: input.period, claims: view.claims, worksheet: view.worksheet, filedBy: input.actor.sub,
      });
    } else {
      if (input.period !== last) throw new AppError(409, ErrorCode.InvalidState, 'Only the latest filed month can be reopened');
      await tx.delete(itcFiledMonths).where(and(eq(itcFiledMonths.storeId, input.storeId), eq(itcFiledMonths.period, input.period)));
    }
    await recordAudit(
      { actor: input.actor, action: input.filed ? 'itc.filed' : 'itc.reopened', resourceKind: 'itc_month', resourceId: `${input.storeId}:${input.period}` },
      { tx },
    );
  });
}

/** The portal line a draft bill is to be made from. */
export async function portalLine(storeId: string, key: string): Promise<PortalLine> {
  const line = (await current(storeId)).lines.find((l) => l.key === key);
  if (!line) throw new AppError(404, ErrorCode.NotFound, 'That document is not in any current statement');
  if (line.docType === 'credit_note') throw AppError.validation('Record a supplier credit note as a return on its bill');
  return line;
}

/** For ClosetX support: how far a store has got with a month. */
export async function reconciliationCounts(storeId: string, period: string) {
  const { rows: month } = await reconciliation(storeId, period);
  const counts = { matched: 0, partial: 0, missing_in_books: 0, missing_in_portal: 0 };
  for (const r of month) counts[r.bucket]++;
  return { period, counts };
}
