import { describe, expect, it } from 'vitest';
import { setOff } from './worksheet.js';

const heads = (igstPaise: number, cgstPaise: number, sgstPaise: number, cessPaise = 0) => ({ igstPaise, cgstPaise, sgstPaise, cessPaise });

describe('input credit set-off', () => {
  it('spends integrated credit where own credit falls short, and never crosses central and state', () => {
    const { cash, carried } = setOff(heads(0, 100, 100), heads(100, 100, 0));
    expect(cash).toEqual(heads(0, 0, 0));
    expect(carried).toEqual(heads(0, 0, 0));
    expect(setOff(heads(0, 0, 100), heads(0, 100, 0))).toMatchObject({ cash: heads(0, 0, 100), carried: heads(0, 100, 0) });
  });

  it('adds credit taken back to the tax owed', () => {
    expect(setOff(heads(0, 100, 100), heads(-10, 40, 40)).cash).toEqual(heads(10, 60, 60));
  });

  it('pays integrated tax from central then state credit, and cess only from cess', () => {
    const { cash, used } = setOff(heads(150, 0, 0, 10), heads(0, 100, 100, 0));
    expect(used.cgst.igst).toBe(100);
    expect(used.sgst.igst).toBe(50);
    expect(cash).toEqual(heads(0, 0, 0, 10));
  });
});
