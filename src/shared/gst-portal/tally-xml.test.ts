import { describe, expect, it } from 'vitest';
import type { GstFact } from '@/shared/invoicing/gstr1.js';
import { buildTallyXml, salesVouchers } from './tally-xml.js';

const fact = (over: Partial<GstFact>) =>
  ({
    doc: 'invoice', channel: 'counter', documentNumber: 'INV-1', documentDate: new Date('2026-04-10T06:00:00Z'), parentNumber: null,
    buyerGstin: null, documentValuePaise: 105_00, taxablePaise: 100_00, cgstPaise: 2_50, sgstPaise: 2_50, igstPaise: 0, ...over,
  }) as GstFact;

describe('tally vouchers', () => {
  it('balances every voucher, naming a paise difference as round-off', () => {
    const [sale, note] = salesVouchers([
      fact({ documentValuePaise: 105_00, taxablePaise: 99_60 }),
      // As the loader hands them over: a note's line figures are negative, its own total is not.
      fact({ doc: 'credit_note', documentNumber: 'CN-1', parentNumber: 'INV-1', taxablePaise: -100_00, cgstPaise: -2_50, sgstPaise: -2_50 }),
    ]);
    for (const v of [sale!, note!]) expect(v.entries.reduce((n, e) => n + e.paise, 0)).toBe(0);
    expect(sale!.entries.find((e) => e.ledger === 'Round Off')!.paise).toBe(-40);
    expect(Object.fromEntries(note!.entries.map((e) => [e.ledger, e.paise]))).toEqual({
      'Counter Sales': -105_00, Sales: 100_00, 'Output CGST': 2_50, 'Output SGST': 2_50,
    });
    expect(() => salesVouchers([fact({ documentValuePaise: 130_00 })])).toThrow(/does not balance/);
  });

  it('writes debits as negative amounts, declares its ledgers and escapes names', () => {
    const xml = buildTallyXml(salesVouchers([fact({ documentNumber: 'A<&>1' })]));
    expect(xml).toContain('<LEDGERNAME>Counter Sales</LEDGERNAME><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE><AMOUNT>-105.00</AMOUNT>');
    expect(xml).toContain('<LEDGER NAME="Output CGST"');
    expect(xml).toContain('<VOUCHERNUMBER>A&lt;&amp;&gt;1</VOUCHERNUMBER>');
    expect(xml).toContain('<DATE>20260410</DATE>');
  });
});
