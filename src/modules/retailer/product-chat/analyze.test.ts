import { describe, expect, it } from 'vitest';
import { PhotoAnalysis, planFromAnalysis } from './analyze.js';

const urls = ['u0', 'u1', 'u2', 'u3'];
const parse = (raw: unknown) => PhotoAnalysis.parse(raw);

describe('planFromAnalysis', () => {
  it('same colour from several angles: one group, best cover first', () => {
    const plan = planFromAnalysis(parse({
      grouping: 'same_product_angles', confidence: 0.9,
      images: [
        { index: 0, group: 0, view: 'detail', heroScore: 3 },
        { index: 1, group: 0, view: 'front', heroScore: 9 },
        { index: 2, group: 0, view: 'back', heroScore: 6 },
        { index: 3, group: 0, view: 'worn', heroScore: 6 },
      ],
    }), urls);
    expect(plan.kind).toBe('same_product_angles');
    expect(plan.makeVariants).toBe(false);
    expect(plan.galleryOrder[0]).toBe('u1');
    expect(plan.groups).toHaveLength(1);
    expect(plan.leftover).toEqual([]);
  });

  it('different colours become variants, each led by its best photo', () => {
    const plan = planFromAnalysis(parse({
      grouping: 'color_variants', confidence: 0.92,
      images: [
        { index: 0, group: 0, colorName: 'Mustard', colorHex: '#d9a93a', heroScore: 5 },
        { index: 1, group: 0, colorName: 'Mustard', heroScore: 8 },
        { index: 2, group: 1, colorName: 'Navy', colorHex: '#24324f', heroScore: 9 },
        { index: 3, group: 1, colorName: 'Navy', heroScore: 4 },
      ],
    }), urls);
    expect(plan.makeVariants).toBe(true);
    expect(plan.groups.map((g) => g.name)).toEqual(['Mustard', 'Navy']);
    expect(plan.groups[0]!.photos).toEqual(['u1', 'u0']);
    expect(plan.groups[1]!.photos).toEqual(['u2', 'u3']);
    expect(plan.groups[0]!.hex).toBe('#D9A93A');
    expect(plan.galleryOrder).toEqual(['u1', 'u0', 'u2', 'u3']);
  });

  it('low confidence never creates variants', () => {
    const plan = planFromAnalysis(parse({
      grouping: 'color_variants', confidence: 0.4,
      images: urls.map((_, index) => ({ index, group: index % 2, colorName: index % 2 ? 'Navy' : 'Mustard' })),
    }), urls);
    expect(plan.makeVariants).toBe(false);
    expect(plan.groups).toHaveLength(1);
    expect(plan.galleryOrder).toHaveLength(4);
  });

  it('colours without names or with duplicate names never create variants', () => {
    const unnamed = planFromAnalysis(parse({
      grouping: 'color_variants', confidence: 0.9,
      images: urls.map((_, index) => ({ index, group: index % 2, ...(index % 2 && { colorName: 'Navy' }) })),
    }), urls);
    expect(unnamed.makeVariants).toBe(false);
    const dup = planFromAnalysis(parse({
      grouping: 'color_variants', confidence: 0.9,
      images: urls.map((_, index) => ({ index, group: index % 2, colorName: 'Blue' })),
    }), urls);
    expect(dup.makeVariants).toBe(false);
  });

  it('different products: keeps the first photo\'s product and leaves the rest out', () => {
    const plan = planFromAnalysis(parse({
      grouping: 'different_products', confidence: 0.9,
      images: [
        { index: 0, group: 0, heroScore: 7 }, { index: 1, group: 1 },
        { index: 2, group: 0, heroScore: 9 }, { index: 3, group: 1 },
      ],
    }), urls);
    expect(plan.kind).toBe('different_products');
    expect(plan.galleryOrder).toEqual(['u2', 'u0']);
    expect(plan.leftover).toEqual(['u1', 'u3']);
    expect(plan.makeVariants).toBe(false);
  });

  it('a photo the model skipped joins the first group, and a bad hex is dropped', () => {
    const analysis = parse({
      grouping: 'same_product_angles',
      images: [{ index: 0, group: 0, colorHex: 'not-a-colour' }],
    });
    expect(analysis.images[0]!.colorHex).toBeUndefined();
    const plan = planFromAnalysis(analysis, urls);
    expect(plan.galleryOrder.sort()).toEqual([...urls]);
  });
});
