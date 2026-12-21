import { describe, expect, it } from 'vitest';
import { allocateDiscountsToLines } from '@/shared/orders/compute-quote.js';

const line = (lineId: string, unitPricePaise: number, qty = 1) => ({ lineId, unitPricePaise, qty }) as never;
const breakdown = (over: Record<string, number>) =>
  ({
    retailerPromoDiscountPaise: 0,
    platformPromoDiscountPaise: 0,
    couponDiscountPaise: 0,
    loyaltyDiscountPaise: 0,
    cgstPaise: 0,
    sgstPaise: 0,
    igstPaise: 0,
    ...over,
  }) as never;

describe('allocateDiscountsToLines', () => {
  it('shares always add up to the aggregate exactly, whatever the split', () => {
    const lines = [line('a', 33_333), line('b', 33_333), line('c', 33_334)];
    const out = allocateDiscountsToLines(lines, breakdown({ couponDiscountPaise: 100, loyaltyDiscountPaise: 7, cgstPaise: 1, sgstPaise: 1, igstPaise: 0 }));
    const sum = (k: 'coupon' | 'points' | 'gst') => [...out.values()].reduce((s, a) => s + a[k], 0);
    expect(sum('coupon')).toBe(100);
    expect(sum('points')).toBe(7);
    expect(sum('gst')).toBe(2);
  });

  it('a tiny last line is not handed the whole rounding remainder', () => {
    // 3 paise of discount over three lines: the old code gave line c the crumbs on top of a floor of 0.
    const lines = [line('a', 1_000), line('b', 1_000), line('c', 1)];
    const out = allocateDiscountsToLines(lines, breakdown({ platformPromoDiscountPaise: 3 }));
    expect(out.get('c')!.platformPromo).toBeLessThanOrEqual(1);
    expect([...out.values()].reduce((s, a) => s + a.platformPromo, 0)).toBe(3);
  });

  it('no line is ever allocated a negative amount, and a free line gets nothing', () => {
    const out = allocateDiscountsToLines([line('a', 0), line('b', 500)], breakdown({ couponDiscountPaise: 99 }));
    expect(out.get('a')!.coupon).toBe(0);
    expect(out.get('b')!.coupon).toBe(99);
  });

  it('an all-free cart with nothing to allocate allocates nothing', () => {
    const out = allocateDiscountsToLines([line('a', 0), line('b', 0)], breakdown({}));
    expect([...out.values()].every((a) => a.coupon === 0 && a.gst === 0)).toBe(true);
  });
});
