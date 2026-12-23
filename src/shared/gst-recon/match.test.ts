import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { paiseOf, parseGstr2bJson, parseGstr2bXlsx } from '@/shared/gst-portal/gstr2b.js';
import { claimOf, claimsFor } from './worksheet.js';
import { lineKey, reconcile, type BookDoc, type PortalLine } from './match.js';

const GSTIN = '29AABCU9603R1ZX';
const json = (docdata: object) => JSON.stringify({ data: { gstin: '27AAFCK1234M1Z1', rtnprd: '042026', docdata } });
const inv = (inum: string, over: object = {}) => ({
  inum, dt: '10-04-2026', val: 1050, pos: '27', rev: 'N', itcavl: 'Y', items: [{ txval: 1000, igst: 50 }], ...over,
});
const portal = (docdata: object, period = '2026-04'): PortalLine[] =>
  parseGstr2bJson(json(docdata)).lines.map((l) => ({ ...l, period, key: lineKey(l) }));
const AMOUNTS = { taxablePaise: 1000_00, igstPaise: 50_00, cgstPaise: 0, sgstPaise: 0, cessPaise: 0 };
const book = (docNo: string, over: Partial<BookDoc> = {}): BookDoc => ({
  kind: 'purchase_bill', id: docNo, ctin: GSTIN, supplierName: 'Mill', docNo, docNoNorm: docNo.replace(/\W/g, '').toUpperCase(),
  fiscalYear: '2026-27', docDate: '2026-04-10', creditNote: false, deferred: false, claimable: AMOUNTS, ...AMOUNTS, ...over,
});
const b2b = (...docs: object[]) => ({ b2b: [{ ctin: GSTIN, trdnm: 'Mill', inv: docs }] });

describe('reading a GSTR-2B', () => {
  it('reads paise without float drift and both shapes of tax', () => {
    expect(paiseOf(1234.57, 'x')).toBe(123457);
    expect(paiseOf('1,000.5', 'x')).toBe(100050);
    expect(() => paiseOf('12.345', 'x')).toThrow(/not an amount/);
    const file = parseGstr2bJson(json(b2b(inv('A1'), inv('A2', { items: undefined, txval: 200, igst: 10 }))));
    expect(file).toMatchObject({ gstin: '27AAFCK1234M1Z1', period: '2026-04' });
    expect(file.lines.map((l) => [l.taxablePaise, l.igstPaise, l.fiscalYear])).toEqual([[1000_00, 50_00, '2026-27'], [200_00, 10_00, '2026-27']]);
  });

  it('refuses what it does not know instead of skipping it', () => {
    expect(() => parseGstr2bJson(json({ b2b: [], b2x: [] }))).toThrow(/b2x/);
    expect(() => parseGstr2bJson('{}')).toThrow(/docdata/);
    expect(() => parseGstr2bJson(json(b2b(inv('A1', { dt: '2026-04-10' }))))).toThrow(/not a date/);
  });

  it('reads the Excel sheet by its header names, adding up the rows of one invoice', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('B2B');
    ws.addRow(['Goods and Services Tax']);
    ws.addRow(['GSTIN of supplier', 'Trade/Legal name', 'Invoice details', '', 'Taxable Value (₹)', 'Tax Amount']);
    ws.addRow(['', '', 'Invoice number', 'Invoice Date', '', 'Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)', 'ITC Availability']);
    ws.addRow([GSTIN, 'Mill', 'A-1', '10-04-2026', 600, 30.150000000000002, 0, 0, 0, 'Yes']);
    ws.addRow([GSTIN, 'Mill', 'A-1', '10-04-2026', 400, 20, 0, 0, 0, 'Yes']);
    const file = await parseGstr2bXlsx(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(file.lines).toHaveLength(1);
    expect(file.lines[0]).toMatchObject({ docNoNorm: 'A1', taxablePaise: 1000_00, igstPaise: 50_15 });
  });
});

describe('a whole workbook', () => {
  it('passes over header-only amendment sheets, and tells original from revised by the group label', async () => {
    const wb = new ExcelJS.Workbook();
    const header = (ws: ExcelJS.Worksheet) => {
      ws.addRow(['GSTIN of supplier', 'Original details', '', 'Revised details', '', 'Taxable Value', 'Integrated Tax', 'Central Tax', 'State/UT Tax', 'Cess', 'ITC Availability']);
      ws.addRow(['', 'Invoice number', 'Invoice Date', 'Invoice number', 'Invoice Date']);
      ws.mergeCells('B1:C1');
      ws.mergeCells('D1:E1');
    };
    const b2b = wb.addWorksheet('B2B');
    b2b.addRow(['GSTIN of supplier', 'Invoice number', 'Invoice Date', 'Taxable Value', 'Integrated Tax', 'Central Tax', 'State/UT Tax', 'Cess', 'ITC Availability']);
    b2b.addRow([GSTIN, 'A-1', '10-04-2026', 600, 30, 0, 0, 0, 'Yes']);
    header(wb.addWorksheet('B2BA'));
    expect((await parseGstr2bXlsx(Buffer.from(await wb.xlsx.writeBuffer()))).lines).toHaveLength(1);

    wb.getWorksheet('B2BA')!.addRow([GSTIN, 'A-1', '10-04-2026', 'A-1R', '11-04-2026', 500, 25, 0, 0, 0, 'Yes']);
    const amended = (await parseGstr2bXlsx(Buffer.from(await wb.xlsx.writeBuffer()))).lines.find((l) => l.section === 'b2ba')!;
    expect(amended).toMatchObject({ docNo: 'A-1R', originalDocNoNorm: 'A1', docDate: '2026-04-11', igstPaise: 25_00 });
  });
});

describe('matching', () => {
  const buckets = (rows: ReturnType<typeof reconcile>) => rows.map((r) => [r.line?.docNo ?? r.doc!.docNo, r.bucket]).sort();

  it('matches within a rupee, shows the head that differs, and lists what each side lacks', () => {
    const rows = reconcile(
      portal(b2b(inv('A-1'), inv('A-2', { items: [{ txval: 1000, igst: 52 }] }), inv('ZZ-9'))),
      [book('A1', { id: 'a1', taxablePaise: 1000_80 }), book('A2'), book('B7')],
      [],
    );
    expect(buckets(rows)).toEqual([['A-1', 'matched'], ['A-2', 'partial'], ['B7', 'missing_in_portal'], ['ZZ-9', 'missing_in_books']]);
    expect(rows.find((r) => r.line?.docNo === 'A-2')!.differences).toEqual({ igstPaise: 2_00 });
  });

  it('keeps the same number from two suppliers apart, and a prior year from this one', () => {
    const rows = reconcile(portal(b2b(inv('A1'))), [book('A1', { ctin: '07AABCU9603R1ZV', id: 'other' }), book('A1', { id: 'old', fiscalYear: '2025-26' })], []);
    expect(rows[0]).toMatchObject({ bucket: 'missing_in_books', doc: null });
  });

  it('suggests a near miss without taking it, and takes it once linked', () => {
    const lines = portal(b2b(inv('INV-100')));
    const docs = [book('INV-10O')];
    const [open] = reconcile(lines, docs, []);
    expect(open!.suggestion).toMatchObject({ id: 'INV-10O', why: 'number' });
    const linked = reconcile(lines, docs, [{ lineKey: lines[0]!.key, linkKind: 'purchase_bill', linkId: 'INV-10O', claim: null, note: null }]);
    expect(linked).toHaveLength(1);
    expect(linked[0]!.bucket).toBe('matched');
  });

  it('takes a supplier credit note back in full unless decided otherwise', () => {
    const lines = portal({ cdnr: [{ ctin: GSTIN, nt: [{ ntnum: 'CN1', typ: 'C', dt: '10-04-2026', itcavl: 'Y', items: [{ txval: 100, igst: 5 }] }] }] });
    const [unentered] = reconcile(lines, [], []);
    expect(claimOf(unentered!).claimed.igstPaise).toBe(5_00);
    const smaller = book('CN1', { creditNote: true, taxablePaise: 100_00, igstPaise: 3_00, claimable: { ...AMOUNTS, taxablePaise: 100_00, igstPaise: 3_00 } });
    expect(claimOf(reconcile(lines, [smaller], [])[0]!).claimed.igstPaise).toBe(5_00);
  });

  it('takes late credit in the month being prepared, once, and an amendment as its difference', () => {
    const lines = portal(b2b(inv('A1')));
    // April is filed with nothing entered: nothing was claimed.
    const april = claimsFor('2026-04', reconcile(lines, [], []), []);
    expect(april).toEqual({});
    // The bill is entered later: May takes it, June does not take it again.
    const entered = reconcile(lines, [book('A1')], []);
    const may = claimsFor('2026-05', entered, [april]);
    expect(may[lines[0]!.key]!.igstPaise).toBe(50_00);
    expect(claimsFor('2026-06', entered, [april, may])).toEqual({});
    // The supplier amends it down after it was claimed: only the difference comes back.
    const amended = portal({ b2ba: [{ ctin: GSTIN, inv: [inv('A-1x', { oinum: 'A1', items: [{ txval: 900, igst: 45 }] })] }] }, '2026-06');
    const june = claimsFor('2026-06', reconcile([...lines, ...amended], [book('A1x', { claimable: { ...AMOUNTS, igstPaise: 45_00, taxablePaise: 900_00 }, igstPaise: 45_00, taxablePaise: 900_00 })], []), [april, may]);
    expect(june[amended[0]!.key]!.igstPaise).toBe(-5_00);
    // Past 30 November after the year nothing more can be claimed.
    expect(claimsFor('2027-11', entered, [])).toEqual({});
  });

  it('lets an amendment replace the original, even from an earlier period, keeping the decision', () => {
    const original = portal(b2b(inv('A1')));
    const amended = portal({ b2ba: [{ ctin: GSTIN, inv: [inv('A1', { oinum: 'A1', items: [{ txval: 900, igst: 45 }] })] }] }, '2026-05');
    const rows = reconcile([...original, ...amended], [book('A1', { taxablePaise: 900_00, igstPaise: 45_00 })], [
      { lineKey: original[0]!.key, linkKind: null, linkId: null, claim: 'deferred', note: 'wait' },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bucket: 'matched', claim: 'deferred', line: { period: '2026-05' } });
  });
});
