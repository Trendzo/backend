/**
 * The export pack of one seller (or of ClosetX) for one return period: the portal JSON, the spreadsheet of
 * registers and the Tally vouchers, stored privately, recorded in `export_runs`. Generating again makes a new run; old ones stay.
 */
import { createHash } from 'node:crypto';
import { desc, eq, isNull } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { exportRuns, retailerStores, type ExportFile } from '@/db/schema/index.js';
import { recordAudit, type AuditParams } from '@/shared/audit.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { newId } from '@/shared/ids.js';
import { gstr1Tables, loadGstr1, type GstFact, type GstTable } from '@/shared/invoicing/gstr1.js';
import { getPlatformEntity } from '@/shared/platform-entity.js';
import { getSignedReadUrl, isStorageConfigured, uploadObject } from '@/shared/storage/index.js';
import { istDate, parseReturnPeriod } from '@/shared/time/ist.js';
import { payables } from '@/shared/purchases/ledger.js';
import { purchaseRegister } from '@/shared/purchases/register.js';
import { buildGstr1Json } from './gstr1-json.js';
import { purchaseTables } from './purchase-sheets.js';
import { buildTallyXml, purchaseVouchers, salesVouchers } from './tally-xml.js';
import { writeWorkbook } from './xlsx.js';

export type ExportScope = { kind: 'seller'; storeId: string } | { kind: 'platform' };

const money = (paise: number) => paise / 100;

/** One row per document line. A credit note's figures are positive: its sheet says it reduces. */
function registerTable(facts: GstFact[], doc: GstFact['doc']): GstTable {
  const note = doc === 'credit_note';
  const sign = note ? -1 : 1;
  return {
    title: note ? 'Credit-note register' : 'Sales register',
    sheet: note ? 'Credit notes' : 'Sales',
    header: ['Document no', 'Date', ...(note ? ['Invoice no'] : []), 'Channel', 'Buyer GSTIN', 'Place of supply', 'HSN', 'UQC', 'Rate %', 'Quantity', 'Document value', 'Taxable', 'IGST', 'CGST', 'SGST'],
    rows: facts
      .filter((f) => f.doc === doc)
      .sort((a, b) => a.documentDate.getTime() - b.documentDate.getTime() || a.sequenceNo - b.sequenceNo)
      .map((f) => [
        f.documentNumber, istDate(f.documentDate), ...(note ? [f.parentNumber ?? ''] : []), f.channel, f.buyerGstin ?? '', f.placeOfSupply,
        f.hsn, f.uqc, f.rateBp / 100, sign * f.qty, money(f.documentValuePaise), money(sign * f.taxablePaise),
        money(sign * f.igstPaise), money(sign * f.cgstPaise), money(sign * f.sgstPaise),
      ]),
  };
}

/** The GSTIN the file is filed under: the seller's own, and every document in it must carry the same one. */
async function filingGstin(scope: ExportScope, facts: GstFact[]): Promise<string> {
  const gstin =
    scope.kind === 'platform'
      ? getPlatformEntity().gstin
      : (await db.query.retailerStores.findFirst({ where: eq(retailerStores.id, scope.storeId), columns: { gstin: true } }))?.gstin;
  if (!gstin) throw new AppError(409, ErrorCode.InvalidState, 'Add the store GSTIN before exporting a return');
  if (facts.some((f) => f.sellerGstin !== gstin)) {
    throw new AppError(409, ErrorCode.InvalidState, 'Some documents in this period were issued under a different GSTIN, so one return cannot hold them. Contact support.');
  }
  return gstin;
}

const folderOf = (scope: ExportScope) => `exports/${scope.kind === 'seller' ? scope.storeId : 'platform'}`;

export async function createGstExport(input: { scope: ExportScope; period: string; actor: AuditParams['actor'] }) {
  if (!isStorageConfigured()) throw new AppError(503, ErrorCode.InternalError, 'File storage is not configured, so an export cannot be stored');
  const { facts, gstr1 } = await loadGstr1({ scope: input.scope, period: input.period });
  const period = parseReturnPeriod(input.period);
  const json = buildGstr1Json({ gstin: await filingGstin(input.scope, facts), period, gstr1 });
  // ClosetX's own pack is its sales only; a seller's carries what she bought too.
  const bought =
    input.scope.kind === 'seller'
      ? await purchaseRegister(input.scope.storeId, istDate(period.start), istDate(new Date(period.end.getTime() - 1)))
      : null;
  const workbook = await writeWorkbook([
    registerTable(facts, 'invoice'),
    registerTable(facts, 'credit_note'),
    ...gstr1Tables(gstr1),
    ...(input.scope.kind === 'seller' && bought
      ? purchaseTables(bought, await payables(db, input.scope.storeId, istDate(new Date())), istDate(new Date()))
      : []),
  ]);
  const tally = buildTallyXml([...salesVouchers(facts), ...(bought ? purchaseVouchers(bought) : [])]);

  const runId = newId('exp');
  const files: ExportFile[] = [];
  for (const file of [
    { name: `gstr1-${input.period}.json`, body: Buffer.from(JSON.stringify(json), 'utf8'), contentType: 'application/json' },
    { name: `ca-pack-${input.period}.xlsx`, body: workbook, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    { name: `tally-${input.period}.xml`, body: Buffer.from(tally, 'utf8'), contentType: 'application/xml' },
  ]) {
    const up = await uploadObject(file.body, {
      folder: folderOf(input.scope),
      publicId: `${runId}-${file.name}`,
      resourceType: 'raw',
      contentType: file.contentType,
      visibility: 'private',
    });
    files.push({ name: file.name, key: up.publicId, sha256: createHash('sha256').update(file.body).digest('hex'), bytes: file.body.length, contentType: file.contentType });
  }

  const storeId = input.scope.kind === 'seller' ? input.scope.storeId : null;
  await db.transaction(async (tx) => {
    await tx.insert(exportRuns).values({ id: runId, storeId, period: input.period, files, generatedBy: input.actor.sub });
    await recordAudit(
      { actor: input.actor, action: 'gst.export', resourceKind: 'export_run', resourceId: runId, after: { period: input.period, storeId } },
      { tx },
    );
  });
  return { id: runId, period: input.period, files: await signed(files) };
}

async function signed(files: ExportFile[]) {
  return Promise.all(files.map(async (f) => ({ name: f.name, sha256: f.sha256, bytes: f.bytes, downloadUrl: await getSignedReadUrl(f.key) })));
}

/** Newest first; every listing hands out fresh short-lived links. */
export async function listGstExports(scope: ExportScope, limit = 50) {
  const runs = await db.query.exportRuns.findMany({
    where: scope.kind === 'seller' ? eq(exportRuns.storeId, scope.storeId) : isNull(exportRuns.storeId),
    orderBy: [desc(exportRuns.createdAt)],
    limit,
  });
  return Promise.all(runs.map(async (r) => ({ id: r.id, period: r.period, createdAt: r.createdAt.toISOString(), files: await signed(r.files) })));
}
