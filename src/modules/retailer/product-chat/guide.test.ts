import { describe, expect, it } from 'vitest';
import { computePrompt, firstOpenRequired, openRequired, promptFor, type GuideInput, type GuideListing } from './guide.js';
import { missingItems } from './draft.js';
import { EMPTY_HINTS, type GuideState } from './types.js';

const state = (over: Partial<GuideState> = {}): GuideState => ({
  skipped: [], confirmed: [], focus: null, language: 'en', hints: { ...EMPTY_HINTS },
  analysis: null, aiFilled: [], pending: null, ...over,
});

const listing = (over: Partial<GuideListing> = {}): GuideListing => ({
  categoryId: null, gender: null, name: '', description: null, descriptionLong: null,
  galleryUrls: [], listingPolicy: 'return', brandId: null, occasion: [], ageGroups: [],
  variantMode: 'single', draftVariantData: null, ...over,
});

const input = (over: Partial<GuideInput> = {}): GuideInput => ({
  listing: null, variants: [], colorNames: [], state: state(),
  caps: { canMockups: true, delegated: false, mockupStarted: false },
  readiness: null,
  lookups: { categoryLabels: new Map(), brandNames: new Map(), occasionTags: ['Wedding'], sizeValues: ['S', 'M', 'L'] },
  ...over,
});

const complete = (over: Partial<GuideListing> = {}) => listing({
  categoryId: 'cat_1', gender: 'her', name: 'Kurta', description: 'Short', descriptionLong: '<p>Long</p>',
  galleryUrls: ['https://memory.test/a.jpg'], ...over,
});

describe('guided product chat: step order', () => {
  it('asks for photos first, then category, gender, name, description', () => {
    expect(firstOpenRequired(input())).toBe('photos');
    expect(firstOpenRequired(input({ listing: listing({ galleryUrls: ['u'] }) }))).toBe('category');
    expect(firstOpenRequired(input({ listing: listing({ galleryUrls: ['u'], categoryId: 'c' }) }))).toBe('gender');
    expect(firstOpenRequired(input({ listing: listing({ galleryUrls: ['u'], categoryId: 'c', gender: 'her' }) }))).toBe('name');
    expect(firstOpenRequired(input({ listing: listing({ galleryUrls: ['u'], categoryId: 'c', gender: 'her', name: 'K' }) }))).toBe('description');
  });

  it('does not block on photos: details given first are followed up, photos are asked last', () => {
    const noPhotos = (over: Partial<GuideListing> = {}) => complete({ galleryUrls: [], ...over });
    expect(firstOpenRequired(input({ listing: noPhotos({ categoryId: null }) }))).toBe('category');
    expect(firstOpenRequired(input({ listing: noPhotos({ name: '' }) }))).toBe('name');
    // Everything else answered (policy included): only the photos remain.
    const answered = input({
      listing: noPhotos(), variants: [{ pricePaise: 9900, compareAtPrice: null, groupIsDefault: true, size: null }],
      state: state({ confirmed: ['copy', 'structure', 'stock', 'policy'] }),
    });
    expect(openRequired(answered)).toEqual(['photos']);
    expect(missingItems(answered).map((m) => m.id)).toEqual(['photos']);
  });

  it('shows the confirm card for drafted copy until the retailer confirms it', () => {
    const base = input({ listing: complete() });
    expect(computePrompt(base)).toMatchObject({ field: 'copy', kind: 'confirm' });
    const confirmed = input({ listing: complete(), state: state({ confirmed: ['copy'] }) });
    expect(computePrompt(confirmed).field).toBe('variantGrid');
  });

  it('after the photos were read, one detected card replaces category, gender, name and copy', () => {
    const detected = input({ listing: complete(), state: state({ aiFilled: ['name', 'category', 'gender'] }) });
    expect(computePrompt(detected)).toMatchObject({ field: 'detected', kind: 'detected' });
    expect(computePrompt(detected).chips.map((c) => c.label)).toEqual(['Looks good']);
    const confirmed = input({ listing: complete(), state: state({ aiFilled: ['name'], confirmed: ['detected', 'copy', 'structure', 'colors'] }) });
    expect(computePrompt(confirmed).field).toBe('variantGrid');
  });

  it('offers "not N colours" only when the photos were split into colours', () => {
    const colours = state({
      aiFilled: ['colors'],
      analysis: { grouping: 'color_variants', colors: [{ name: 'Mustard', hex: null, photoCount: 2 }, { name: 'Navy', hex: null, photoCount: 2 }], photoCount: 4, leftoverCount: 0, leftoverUrls: [] },
    });
    const prompt = computePrompt(input({ listing: complete({ variantMode: 'color_size' }), state: colours }));
    expect(prompt.chips.map((c) => c.label)).toEqual(['Looks good', 'Not 2 colours']);
  });

  it('a draft that skipped photo reading still asks for category first', () => {
    expect(computePrompt(input({ listing: listing({ galleryUrls: ['u'] }) })).field).toBe('category');
  });

  it('single product: sizes, price and stock are ONE step, then policy', () => {
    const base = { listing: complete(), state: state({ confirmed: ['copy', 'structure'] }) };
    expect(computePrompt(input(base))).toMatchObject({ field: 'variantGrid', kind: 'variantGrid' });
    const priced = { ...base, variants: [{ pricePaise: 50000, compareAtPrice: null, groupIsDefault: true, size: null }] };
    expect(computePrompt(input(priced)).field).toBe('variantGrid'); // price known, stock not confirmed
    const stocked = { ...priced, state: state({ confirmed: ['copy', 'structure', 'stock'] }) };
    expect(computePrompt(input(stocked)).field).toBe('policy');
  });

  it('several colours: the variant builder is the only step until it is saved', () => {
    const multi = complete({ variantMode: 'color_size' });
    const base = { listing: multi, state: state({ confirmed: ['copy'] }) };
    expect(computePrompt(input(base)).field).toBe('variantGrid');
    const withColors = {
      listing: complete({ variantMode: 'color_size', draftVariantData: { colors: [{ name: 'Blue', sizes: [{ size: '', price: '', stock: '0' }] }] } }),
      state: state({ confirmed: ['copy', 'colors'] }),
    };
    expect(computePrompt(input(withColors)).field).toBe('variantGrid');
    const gridDone = {
      listing: complete({ variantMode: 'color_size' }),
      variants: [{ pricePaise: 50000, compareAtPrice: null, groupIsDefault: false, size: 'M' }], colorNames: ['Blue'],
      state: state({ confirmed: ['copy', 'colors', 'sizes', 'stock'] }),
    };
    expect(computePrompt(input(gridDone)).field).toBe('policy');
  });

  it('one size across several colours settles the grid once confirmed', () => {
    const prompt = computePrompt(input({
      listing: complete({ variantMode: 'color_size' }),
      variants: [{ pricePaise: 89900, compareAtPrice: null, groupIsDefault: false, size: null }],
      colorNames: ['Blue'], state: state({ confirmed: ['copy', 'colors', 'sizes', 'stock'] }),
    }));
    expect(prompt.field).toBe('policy');
  });

  it('an unpriced staged row keeps the grid open even if another variant is priced', () => {
    const listingWithPending = complete({
      variantMode: 'color_size',
      draftVariantData: { colors: [{ name: 'Red', sizes: [{ size: 'M', price: '', stock: '0' }] }] },
    });
    const prompt = computePrompt(input({
      listing: listingWithPending,
      variants: [{ pricePaise: 50000, compareAtPrice: null, groupIsDefault: false, size: 'S' }],
      colorNames: ['Blue'], state: state({ confirmed: ['copy', 'colors', 'sizes', 'stock'] }),
    }));
    expect(prompt.field).toBe('variantGrid');
  });

  it('skips the policy question when the platform controls policy', () => {
    const delegated = input({
      listing: complete(), variants: [{ pricePaise: 100, compareAtPrice: null, groupIsDefault: true, size: null }],
      state: state({ confirmed: ['copy', 'structure', 'stock'] }), caps: { canMockups: false, delegated: true, mockupStarted: false },
    });
    expect(firstOpenRequired(delegated)).toBeNull();
  });

  it('never asks optional details one by one: required done goes straight to review', () => {
    const ready = {
      listing: complete(), variants: [{ pricePaise: 100, compareAtPrice: null, groupIsDefault: true, size: null }],
      state: state({ confirmed: ['copy', 'structure', 'stock', 'policy'] }),
    };
    const prompt = computePrompt(input(ready));
    expect(prompt.field).toBe('review');
    expect(prompt.progress).toEqual({ done: 6, total: 6 });
    expect(prompt.chips.map((c) => c.label)).toEqual(['Name', 'Category', 'Price', 'Stock', 'Brand', 'Occasion', 'Age group']);
  });

  it('lists every open required step, in order, for the missing-items chips', () => {
    const open = openRequired(input({ listing: complete({ categoryId: null, gender: null }), state: state() }));
    expect(open).toEqual(['category', 'gender', 'copy', 'variantGrid', 'policy']);
  });

  it('category chips come from photo hints and offer the full picker', () => {
    const withHint = input({
      listing: listing({ galleryUrls: ['u'] }),
      state: state({ hints: { ...EMPTY_HINTS, categoryIds: ['c1', 'c2'] } }),
      lookups: { categoryLabels: new Map([['c1', 'Kurtas']]), brandNames: new Map(), occasionTags: [], sizeValues: [] },
    });
    const prompt = computePrompt(withHint);
    expect(prompt.chips.map((c) => c.label)).toEqual(['Kurtas']);
    expect(prompt.browse).toBe('category');
  });

  it('only optional steps can be skipped', () => {
    expect(promptFor('price', input({ listing: complete() })).allowSkip).toBe(false);
    expect(promptFor('brand', input({ listing: complete() })).allowSkip).toBe(true);
  });
});
