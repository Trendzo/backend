/**
 * Reads the GSTR-2B a retailer downloads from the GST portal (JSON or Excel) into one list of documents.
 *
 * UNVERIFIED AGAINST A REAL PORTAL FILE: GSTN publishes no schema. The JSON keys follow GSP API samples (tax
 * on `items[]` in some, flat on the document in others, both read here); the Excel headers follow one
 * third-party reader. Anything unrecognised is refused with a message rather than skipped silently.
 */
import ExcelJS from 'exceljs';
import { AppError } from '@/shared/errors/app-error.js';
import { normalizeBillNo } from '@/shared/purchases/bill-math.js';
import { isCalendarDate, istDayRange, istFiscalYear } from '@/shared/time/ist.js';

export type TwoBSection = 'b2b' | 'b2ba' | 'cdnr' | 'cdnra';
export type TwoBDocType = 'invoice' | 'debit_note' | 'credit_note';
export type TwoBLine = {
  section: TwoBSection;
  ctin: string;
  tradeName: string;
  docType: TwoBDocType;
  docNo: string;
  docNoNorm: string;
  fiscalYear: string;
  docDate: string;
  /** For an amendment: the document it replaces. */
  originalDocNoNorm: string | null;
  valuePaise: number;
  placeOfSupply: string;
  reverseCharge: boolean;
  itcAvailable: boolean;
  reason: string;
  taxablePaise: number;
  igstPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  cessPaise: number;
};
export type TwoBFile = {
  /** Null when the file does not say (the Excel download's layout for it is not known). */
  gstin: string | null;
  period: string | null;
  lines: TwoBLine[];
  /** Sections present in the file that are not reconciled here (imports, ISD…), with their document counts. */
  skipped: Record<string, number>;
};

const MAX_LINES = 20_000;
const SECTIONS: TwoBSection[] = ['b2b', 'b2ba', 'cdnr', 'cdnra'];
const OTHER_SECTIONS = ['isd', 'isda', 'impg', 'impgsez', 'ecom', 'ecoma', 'itcrev'];

const bad = (message: string) => AppError.validation(`Could not read the GSTR-2B file: ${message}`);

/** Rupees as the portal writes them (number or string) to paise, without float drift. */
export function paiseOf(value: unknown, field: string): number {
  if (value === undefined || value === null || value === '') return 0;
  const text = typeof value === 'number' ? value.toFixed(2) : String(value).replaceAll(',', '').trim();
  const m = /^(-?)(\d{1,13})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw bad(`"${text.slice(0, 30)}" is not an amount (${field})`);
  const paise = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0'));
  return m[1] ? -paise : paise;
}

function dateOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const m = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(String(value ?? '').trim());
  const iso = m ? `${m[3]}-${m[2]}-${m[1]}` : '';
  if (!iso || !isCalendarDate(iso)) throw bad(`"${String(value).slice(0, 20)}" is not a date (DD-MM-YYYY)`);
  return iso;
}

const text = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

function line(input: Omit<TwoBLine, 'docNoNorm' | 'fiscalYear' | 'originalDocNoNorm'> & { originalDocNo: string }): TwoBLine {
  const { originalDocNo, ...rest } = input;
  if (!/^[0-9A-Z]{15}$/.test(rest.ctin)) throw bad(`"${rest.ctin.slice(0, 20)}" is not a GSTIN`);
  const docNoNorm = normalizeBillNo(rest.docNo);
  if (!docNoNorm) throw bad(`a document of ${rest.ctin} has no number`);
  return {
    ...rest,
    docNoNorm,
    fiscalYear: istFiscalYear(istDayRange(rest.docDate).start),
    originalDocNoNorm: originalDocNo ? normalizeBillNo(originalDocNo) : null,
  };
}

type Json = Record<string, unknown>;
const object = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : null);
const list = (v: unknown, what: string): Json[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => !object(x))) throw bad(`"${what}" is not a list`);
  return v as Json[];
};

export function parseGstr2bJson(raw: string): TwoBFile {
  let root: unknown;
  try {
    root = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    throw bad('it is not valid JSON');
  }
  // The statement sits at the top or under one or two `data` wrappers, depending on who downloaded it.
  let body = object(root);
  while (body && !body.docdata && object(body.data)) body = object(body.data);
  const docdata = object(body?.docdata);
  if (!body || !docdata) throw bad('there is no "docdata" in it. Download the GSTR-2B JSON from the portal');

  const unknown = Object.keys(docdata).filter((k) => !(SECTIONS as string[]).includes(k) && !OTHER_SECTIONS.includes(k));
  if (unknown.length) throw bad(`it has sections this reader does not know: ${unknown.join(', ')}`);

  const lines: TwoBLine[] = [];
  for (const section of SECTIONS) {
    const notes = section.startsWith('cdnr');
    for (const party of list(docdata[section], section)) {
      for (const doc of list(party[notes ? 'nt' : 'inv'], `${section} documents`)) {
        const items = list(doc.items, 'items');
        const amounts = items.length ? items : [doc];
        const total = (key: string) => amounts.reduce((n, a) => n + paiseOf(a[key], key), 0);
        lines.push(
          line({
            section,
            ctin: text(party.ctin).toUpperCase(),
            tradeName: text(party.trdnm),
            docType: notes ? (text(doc.typ) === 'D' ? 'debit_note' : 'credit_note') : 'invoice',
            docNo: text(notes ? doc.ntnum : doc.inum),
            originalDocNo: text(notes ? doc.ontnum : doc.oinum),
            docDate: dateOf(doc.dt),
            valuePaise: paiseOf(doc.val, 'val'),
            placeOfSupply: text(doc.pos),
            reverseCharge: text(doc.rev) === 'Y',
            itcAvailable: text(doc.itcavl) !== 'N',
            reason: text(doc.rsn),
            taxablePaise: total('txval'),
            igstPaise: total('igst'),
            cgstPaise: total('cgst'),
            sgstPaise: total('sgst'),
            cessPaise: total('cess'),
          }),
        );
        if (lines.length > MAX_LINES) throw bad('it has too many documents');
      }
    }
  }
  const skipped: Record<string, number> = {};
  for (const key of OTHER_SECTIONS) {
    const value = docdata[key];
    if (Array.isArray(value) && value.length) skipped[key] = value.length;
  }
  const rtnprd = /^(\d{2})(\d{4})$/.exec(text(body.rtnprd));
  return { gstin: text(body.gstin).toUpperCase() || null, period: rtnprd ? `${rtnprd[2]}-${rtnprd[1]}` : null, lines, skipped };
}

// ───────────────────────── Excel ─────────────────────────

const MAX_UNZIPPED = 60 * 1024 * 1024;

/** An XLSX is a zip: refuse one whose declared contents would not fit in memory, before unpacking it. */
export function assertZipSize(file: Buffer): void {
  const end = file.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > file.length) throw bad('it is not an Excel (.xlsx) file');
  let at = file.readUInt32LE(end + 16);
  let total = 0;
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    if (at + 46 > file.length || file.readUInt32LE(at) !== 0x02014b50) throw bad('the file is damaged');
    total += file.readUInt32LE(at + 24);
    at += 46 + file.readUInt16LE(at + 28) + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  if (total > MAX_UNZIPPED) throw bad('it unpacks to more than is reasonable for a return');
}

const squash = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, '');
const SHEETS: Record<TwoBSection, string> = { b2b: 'b2b', b2ba: 'b2ba', cdnr: 'b2bcdnr', cdnra: 'b2bcdnra' };

type Field =
  | 'ctin' | 'tradeName' | 'docNo' | 'noteType' | 'docDate' | 'value' | 'pos' | 'rev' | 'taxable'
  | 'igst' | 'cgst' | 'sgst' | 'cess' | 'itc' | 'reason' | 'originalDocNo';
/** Header texts (letters and digits only, matched at the start) that name each column. */
const HEADERS: Record<Field, string[]> = {
  ctin: ['gstinofsupplier'],
  tradeName: ['tradelegalname'],
  docNo: ['invoicenumber', 'notenumber'],
  noteType: ['notetype'],
  docDate: ['invoicedate', 'notedate'],
  value: ['invoicevalue', 'notevalue'],
  pos: ['placeofsupply'],
  rev: ['supplyattract'],
  taxable: ['taxablevalue'],
  igst: ['integratedtax'],
  cgst: ['centraltax'],
  sgst: ['stateuttax'],
  cess: ['cess'],
  itc: ['itcavailability'],
  reason: ['reason'],
  originalDocNo: ['originalinvoicenumber', 'originalnotenumber'],
};
const REQUIRED: Field[] = ['ctin', 'docNo', 'docDate', 'taxable', 'igst', 'cgst', 'sgst', 'itc'];

const cellText = (v: ExcelJS.CellValue): string => {
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if ('result' in v) return text(v.result);
    if ('text' in v) return text(v.text);
  }
  return text(v);
};

/** Where each column is, read from the (up to two-row, merged) header. */
function locate(sheet: ExcelJS.Worksheet, section: TwoBSection) {
  let headerAt = 0;
  for (let r = 1; r <= Math.min(sheet.rowCount, 12) && !headerAt; r++) {
    const cells = (sheet.getRow(r).values as ExcelJS.CellValue[]).map((c) => squash(cellText(c ?? '')));
    if (cells.some((c) => c.startsWith('gstinofsupplier'))) headerAt = r;
  }
  if (!headerAt) throw bad(`sheet "${sheet.name}" has no "GSTIN of supplier" header`);
  const amend = section.endsWith('a');
  const found = new Map<Field, Set<number>>();
  let dataFrom = headerAt + 1;
  for (const r of [headerAt, headerAt + 1]) {
    sheet.getRow(r).eachCell((cell, col) => {
      const name = squash(cellText(cell.value));
      // In an amendment sheet the plain headers are the revised figures. The original document is named either
      // by its own header or by the group label above it (a merged cell reads as its label in every column).
      const original = amend && [name, squash(cellText(sheet.getRow(headerAt).getCell(col).value))].some((n) => n.startsWith('original'));
      for (const [field, prefixes] of Object.entries(HEADERS) as Array<[Field, string[]]>) {
        if (original && field === 'docNo' && prefixes.some((p) => name.startsWith(p))) {
          found.set('originalDocNo', (found.get('originalDocNo') ?? new Set()).add(col));
          dataFrom = Math.max(dataFrom, r + 1);
        }
        if (original && field !== 'originalDocNo') continue;
        if (prefixes.some((p) => name.startsWith(p))) {
          found.set(field, (found.get(field) ?? new Set()).add(col));
          if (r > headerAt) dataFrom = r + 1;
        }
      }
    });
  }
  // Two columns for one figure means the layout is not the one understood here: guessing would read wrong data.
  const twice = [...found].filter(([, cols]) => cols.size > 1).map(([field]) => field);
  if (twice.length) throw bad(`sheet "${sheet.name}" has more than one column for: ${twice.join(', ')}`);
  const columns = new Map([...found].map(([field, cols]) => [field, [...cols][0]!]));
  const missing = [...REQUIRED, ...(amend ? (['originalDocNo'] as const) : [])].filter((f) => !columns.has(f));
  if (missing.length) throw bad(`sheet "${sheet.name}" lacks the columns for: ${missing.join(', ')}`);
  return { columns, dataFrom };
}

function namesASupplier(sheet: ExcelJS.Worksheet): boolean {
  for (let r = 1; r <= sheet.rowCount; r++) {
    const cells = sheet.getRow(r).values as ExcelJS.CellValue[];
    if (cells.some((c) => /^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(cellText(c ?? '').toUpperCase()))) return true;
  }
  return false;
}

export async function parseGstr2bXlsx(file: Buffer): Promise<TwoBFile> {
  assertZipSize(file);
  const book = new ExcelJS.Workbook();
  try {
    await book.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw bad('it is not an Excel (.xlsx) file');
  }
  const lines: TwoBLine[] = [];
  let found = 0;
  for (const section of SECTIONS) {
    const sheet = book.worksheets.find((s) => squash(s.name) === SHEETS[section]);
    if (!sheet) continue;
    found++;
    if (sheet.rowCount > MAX_LINES) throw bad('it has too many rows');
    // The portal ships every sheet, most of them with headers only: a sheet naming no supplier has nothing to read.
    if (!namesASupplier(sheet)) continue;
    const { columns, dataFrom } = locate(sheet, section);
    const notes = section.startsWith('cdnr');
    // The portal writes a row per tax rate: rows of one document are added together.
    const documents = new Map<string, TwoBLine>();
    for (let r = dataFrom; r <= sheet.rowCount; r++) {
      const row = sheet.getRow(r);
      const raw = (f: Field) => (columns.has(f) ? row.getCell(columns.get(f)!).value : '');
      const str = (f: Field) => cellText(raw(f));
      // A number stays a number: as text its binary tail would read as extra decimals.
      const amount = (f: Field) => {
        const v = raw(f);
        const n = v && typeof v === 'object' && 'result' in v ? v.result : v;
        return typeof n === 'number' ? n : str(f);
      };
      if (!str('ctin') || !str('docNo')) continue;
      const dated = raw('docDate');
      const next = line({
        section,
        ctin: str('ctin').toUpperCase(),
        tradeName: str('tradeName'),
        docType: notes ? (squash(str('noteType')).startsWith('debit') ? 'debit_note' : 'credit_note') : 'invoice',
        docNo: str('docNo'),
        originalDocNo: str('originalDocNo'),
        docDate: dateOf(dated instanceof Date ? dated : str('docDate')),
        valuePaise: paiseOf(amount('value'), 'value'),
        placeOfSupply: str('pos'),
        reverseCharge: squash(str('rev')).startsWith('y'),
        itcAvailable: !squash(str('itc')).startsWith('n'),
        reason: str('reason'),
        taxablePaise: paiseOf(amount('taxable'), 'taxable value'),
        igstPaise: paiseOf(amount('igst'), 'integrated tax'),
        cgstPaise: paiseOf(amount('cgst'), 'central tax'),
        sgstPaise: paiseOf(amount('sgst'), 'state tax'),
        cessPaise: paiseOf(amount('cess'), 'cess'),
      });
      const key = `${next.ctin}|${next.docNoNorm}|${next.fiscalYear}`;
      const seen = documents.get(key);
      if (!seen) documents.set(key, next);
      else for (const k of ['taxablePaise', 'igstPaise', 'cgstPaise', 'sgstPaise', 'cessPaise'] as const) seen[k] += next[k];
    }
    lines.push(...documents.values());
  }
  if (!found) throw bad('it has none of the B2B or B2B-CDNR sheets');
  // Say which other sheets held something, so nothing is dropped without a word.
  const skipped: Record<string, number> = {};
  const summaries = ['readme', 'itcavailable', 'itcnotavailable', 'itcreversal', 'itcrejected'];
  for (const sheet of book.worksheets) {
    const name = squash(sheet.name);
    if (Object.values(SHEETS).includes(name) || summaries.includes(name)) continue;
    // Six rows of titles and headers come before any data on the portal's sheets.
    if (sheet.actualRowCount > 6) skipped[sheet.name] = sheet.actualRowCount - 6;
  }
  return { gstin: null, period: null, lines, skipped };
}
