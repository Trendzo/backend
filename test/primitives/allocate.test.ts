import { describe, expect, it } from 'vitest';
import { allocateProportional, roundToRupee } from '../../src/shared/money/allocate.js';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('allocateProportional', () => {
  it('splits exactly when the shares divide evenly', () => {
    expect(allocateProportional(300, [1, 1, 1])).toEqual([100, 100, 100]);
  });

  it('hands the leftover paise to the largest remainders, never losing or inventing one', () => {
    // 100 over three equal weights: 33.33 each -> one line carries the extra paisa.
    const out = allocateProportional(100, [1, 1, 1]);
    expect(sum(out)).toBe(100);
    expect([...out].sort()).toEqual([33, 33, 34]);
  });

  it('is proportional to the weights', () => {
    expect(allocateProportional(1000, [1, 3])).toEqual([250, 750]);
  });

  it('is deterministic on ties (earlier line gets the extra paisa)', () => {
    expect(allocateProportional(1, [1, 1])).toEqual([1, 0]);
    expect(allocateProportional(2, [1, 1, 1])).toEqual([1, 1, 0]);
  });

  it('never gives anything to a zero-weight line', () => {
    expect(allocateProportional(100, [0, 1, 0, 2])).toEqual([0, 33, 0, 67]);
  });

  it('never yields a negative share and always sums to the total (random carts)', () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let i = 0; i < 500; i += 1) {
      const n = 1 + (rand() % 8);
      const weights = Array.from({ length: n }, () => rand() % 100_000);
      if (sum(weights) === 0) weights[0] = 1;
      const total = rand() % 5_000_000;
      const out = allocateProportional(total, weights);
      expect(sum(out)).toBe(total);
      expect(out.every((x) => Number.isInteger(x) && x >= 0)).toBe(true);
      // No line is more than 1 paisa away from its exact share.
      const w = sum(weights);
      out.forEach((x, idx) => {
        expect(Math.abs(x - (total * weights[idx]!) / w)).toBeLessThan(1);
      });
    }
  });

  it('survives products that overflow 2^53', () => {
    const total = 9_000_000_000_000; // 9e12 paise
    const out = allocateProportional(total, [3_000_000_000_000, 6_000_000_000_000]);
    expect(out).toEqual([3_000_000_000_000, 6_000_000_000_000]);
  });

  it('allocates zero to everything when the total is zero (even with zero weights)', () => {
    expect(allocateProportional(0, [0, 0])).toEqual([0, 0]);
    expect(allocateProportional(0, [5, 7])).toEqual([0, 0]);
  });

  it('returns an empty list for no lines when the total is zero', () => {
    expect(allocateProportional(0, [])).toEqual([]);
  });

  it('refuses inputs that cannot be allocated instead of guessing', () => {
    expect(() => allocateProportional(100, [])).toThrow(RangeError);
    expect(() => allocateProportional(100, [0, 0])).toThrow(RangeError);
    expect(() => allocateProportional(-1, [1])).toThrow(RangeError);
    expect(() => allocateProportional(1.5, [1])).toThrow(RangeError);
    expect(() => allocateProportional(10, [1, -1])).toThrow(RangeError);
    expect(() => allocateProportional(10, [1, 0.5])).toThrow(RangeError);
    expect(() => allocateProportional(10, [Number.NaN])).toThrow(RangeError);
  });
});

describe('roundToRupee', () => {
  it('rounds to the nearest 100 paise, halves up', () => {
    expect(roundToRupee(0)).toBe(0);
    expect(roundToRupee(49)).toBe(0);
    expect(roundToRupee(50)).toBe(100);
    expect(roundToRupee(149)).toBe(100);
    expect(roundToRupee(150)).toBe(200);
    expect(roundToRupee(1_000_049)).toBe(1_000_000);
  });

  it('is symmetric for negatives (credit notes)', () => {
    expect(roundToRupee(-49)).toBe(0);
    expect(roundToRupee(-50)).toBe(-100);
    expect(roundToRupee(-150)).toBe(-200);
  });

  it('refuses non-integers', () => {
    expect(() => roundToRupee(10.5)).toThrow(RangeError);
  });
});
