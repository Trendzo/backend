/**
 * The GSTR-1 upload file in the GST portal's JSON layout. GSTN publishes no schema, so this module is the ONE
 * place that knows the field names, and a generated file must be imported into the GST Offline Tool before the
 * first real filing. Prepared for review: nothing here files anything.
 */
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import type { Gstr1 } from '@/shared/invoicing/gstr1.js';
import type { ReturnPeriod } from '@/shared/time/ist.js';

export const GSTR1_JSON_VERSION = 'GST3.1.6';

/** Table 13 nature-of-document numbers, in the order of the form. */
const DOC_NATURE = { invoice: 1, credit_note: 5 } as const;

const amount = (paise: number) => Math.round(paise) / 100;
const dmy = (isoDate: string) => `${isoDate.slice(8, 10)}-${isoDate.slice(5, 7)}-${isoDate.slice(0, 4)}`;

type Row = { rateBp: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number };
const det = (r: Row) => ({
  rt: r.rateBp / 100,
  txval: amount(r.taxablePaise),
  iamt: amount(r.igstPaise),
  camt: amount(r.cgstPaise),
  samt: amount(r.sgstPaise),
  csamt: 0,
});
const items = (rows: Row[]) => rows.map((r, i) => ({ num: i + 1, itm_det: det(r) }));

/** Rows grouped by key, keeping first-seen order. */
function groupBy<T>(rows: T[], keyOf: (row: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups.values()];
}

export function buildGstr1Json(input: { gstin: string; period: ReturnPeriod; gstr1: Gstr1 }) {
  const { gstin, period, gstr1: r } = input;

  if ([...r.hsnB2b, ...r.hsnB2c].some((h) => !/^\d{4,8}$/.test(h.hsn))) {
    throw new AppError(409, ErrorCode.InvalidState, 'Some sold items have no HSN code, so the portal file cannot be built. Add HSN codes to those products.');
  }

  const supplyType = (supply: string) => (supply === 'inter_state' ? 'INTER' : 'INTRA');
  const hsnRows = (rows: Gstr1['hsnB2b']) =>
    rows.map((h, i) => ({ num: i + 1, hsn_sc: h.hsn, uqc: h.uqc, qty: h.qty, ...det(h) }));
  const operator = (etin: string | null) => (etin ? { etin } : {});

  const b2b = groupBy(r.b2b, (x) => x.gstin).map((ofBuyer) => ({
    ctin: ofBuyer[0]!.gstin,
    inv: groupBy(ofBuyer, (x) => x.invoiceNumber).map((rows) => ({
      inum: rows[0]!.invoiceNumber,
      idt: dmy(rows[0]!.invoiceDate),
      val: amount(rows[0]!.invoiceValuePaise),
      pos: rows[0]!.placeOfSupply,
      rchrg: 'N',
      inv_typ: 'R',
      ...operator(rows[0]!.etin),
      itms: items(rows),
    })),
  }));

  const b2cl = groupBy(r.b2cl, (x) => x.placeOfSupply).map((ofState) => ({
    pos: ofState[0]!.placeOfSupply,
    inv: groupBy(ofState, (x) => x.invoiceNumber).map((rows) => ({
      inum: rows[0]!.invoiceNumber,
      idt: dmy(rows[0]!.invoiceDate),
      val: amount(rows[0]!.invoiceValuePaise),
      ...operator(rows[0]!.etin),
      itms: items(rows),
    })),
  }));

  const b2cs = r.b2cs.map((x) => ({
    sply_ty: supplyType(x.supply),
    pos: x.placeOfSupply,
    typ: x.etin ? 'E' : 'OE',
    ...operator(x.etin),
    ...det(x),
  }));

  const note = (rows: Array<Gstr1['cdnur'][number]>) => ({
    ntty: 'C',
    nt_num: rows[0]!.noteNumber,
    nt_dt: dmy(rows[0]!.noteDate),
    val: amount(rows[0]!.noteValuePaise),
    pos: rows[0]!.placeOfSupply,
    itms: items(rows),
  });
  const cdnr = groupBy(r.cdnr, (x) => x.gstin).map((ofBuyer) => ({
    ctin: ofBuyer[0]!.gstin,
    nt: groupBy(ofBuyer, (x) => x.noteNumber).map((rows) => ({ ...note(rows), rchrg: 'N', inv_typ: 'R' })),
  }));
  const cdnur = groupBy(r.cdnur, (x) => x.noteNumber).map((rows) => ({ typ: 'B2CL', ...note(rows) }));

  const docDet = groupBy(r.docs, (d) => d.kind).map((ofKind) => ({
    doc_num: DOC_NATURE[ofKind[0]!.kind],
    docs: ofKind.map((d, i) => ({ num: i + 1, from: d.from, to: d.to, totnum: d.count, cancel: d.cancelled, net_issue: d.count - d.cancelled })),
  }));

  const m = r.marketplace;
  return {
    gstin,
    fp: period.fp,
    filing_typ: period.filingType,
    version: GSTR1_JSON_VERSION,
    hash: 'hash',
    ...(b2b.length ? { b2b } : {}),
    ...(b2cl.length ? { b2cl } : {}),
    ...(b2cs.length ? { b2cs } : {}),
    ...(cdnr.length ? { cdnr } : {}),
    ...(cdnur.length ? { cdnur } : {}),
    hsn: { hsn_b2b: hsnRows(r.hsnB2b), hsn_b2c: hsnRows(r.hsnB2c) },
    doc_issue: { doc_det: docDet },
    ...(m?.ecoGstin
      ? { supeco: { clttx: [{ etin: m.ecoGstin, suppval: amount(m.taxablePaise), igst: amount(m.igstPaise), cgst: amount(m.cgstPaise), sgst: amount(m.sgstPaise), cess: 0 }] } }
      : {}),
  };
}
