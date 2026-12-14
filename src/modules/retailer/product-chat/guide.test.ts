import { describe, expect, it } from 'vitest';
import { computePrompt, firstOpenRequired, promptFor, type GuideInput, type GuideListing } from './guide.js';
import { EMPTY_HINTS, type GuideState } from './types.js';

const state = (over: Partial<GuideState> = {}): GuideState => ({
  skipped: [], confirmed: [], focus: null, language: 'en', hints: { ...EMPTY_HINTS }, ...over,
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

  it('shows the confirm card for drafted copy until the retailer confirms it', () => {
    const base = input({ listing: complete() });
    expect(computePrompt(base)).toMatchObject({ field: 'copy', kind: 'confirm' });
    const confirmed = input({ listing: complete(), state: state({ confirmed: ['copy'] }) });
    expect(computePrompt(confirmed).field).toBe('structure');
  });

  it('single product: price, then stock, then policy', () => {
    const base = { listing: complete(), state: state({ confirmed: ['copy', 'structure'] }) };
    expect(computePrompt(input(base)).field).toBe('price');
    const priced = { ...base, variants: [{ pricePaise: 50000, compareAtPrice: null, groupIsDefault: true, size: null }] };
    expect(computePrompt(input(priced)).field).toBe('stock');
    const stocked = { ...priced, state: state({ confirmed: ['copy', 'structure', 'stock'] }) };
    expect(computePrompt(input(stocked)).field).toBe('policy');
  });

  it('several colours and sizes: colours, then sizes, then price', () => {
    const multi = complete({ variantMode: 'color_size' });
    const base = { listing: multi, state: state({ confirmed: ['copy', 'structure'] }) };
    expect(computePrompt(input(base)).field).toBe('colors');
    const withColors = {
      listing: complete({ variantMode: 'color_size', draftVariantData: { colors: [{ name: 'Blue', sizes: [{ size: '', price: '', stock: '0' }] }] } }),
      state: state({ confirmed: ['copy', 'structure', 'colors'] }),
    };
    expect(computePrompt(input(withColors)).field).toBe('sizes');
    const withSizes = {
      listing: complete({ variantMode: 'color_size', draftVariantData: { colors: [{ name: 'Blue', sizes: [{ size: 'M', price: '', stock: '0' }] }] } }),
      state: state({ confirmed: ['copy', 'structure', 'colors', 'sizes'] }),
    };
    expect(computePrompt(input(withSizes)).field).toBe('price');
  });

  it('an unpriced staged row keeps the price question open even if another variant is priced', () => {
    const listingWithPending = complete({
      variantMode: 'color_size',
      draftVariantData: { colors: [{ name: 'Red', sizes: [{ size: 'M', price: '', stock: '0' }] }] },
    });
    const prompt = computePrompt(input({
      listing: listingWithPending,
      variants: [{ pricePaise: 50000, compareAtPrice: null, groupIsDefault: false, size: 'S' }],
      colorNames: ['Blue'], state: state({ confirmed: ['copy', 'structure', 'colors', 'sizes'] }),
    }));
    expect(prompt.field).toBe('price');
  });

  it('skips the policy question when the platform controls policy', () => {
    const delegated = input({
      listing: complete(), variants: [{ pricePaise: 100, compareAtPrice: null, groupIsDefault: true, size: null }],
      state: state({ confirmed: ['copy', 'structure', 'stock'] }), caps: { canMockups: false, delegated: true, mockupStarted: false },
    });
    expect(firstOpenRequired(delegated)).toBeNull();
  });

  it('asks optional fields once each, honours skip and skip-all, then reviews', () => {
    const ready = {
      listing: complete(), variants: [{ pricePaise: 100, compareAtPrice: null, groupIsDefault: true, size: null }],
    };
    const confirmed = ['copy', 'structure', 'stock', 'policy'];
    expect(computePrompt(input({ ...ready, state: state({ confirmed }) })).field).toBe('brand');
    expect(computePrompt(input({ ...ready, state: state({ confirmed, skipped: ['brand'] }) })).field).toBe('mrp');
    const skipAll = state({ confirmed, skipped: ['brand', 'mrp', 'occasion', 'ageGroups', 'mockups'] });
    expect(computePrompt(input({ ...ready, state: skipAll })).field).toBe('review');
  });

  it('does not offer mockups without permission, and counts progress out of seven required steps', () => {
    const ready = {
      listing: complete(), variants: [{ pricePaise: 100, compareAtPrice: null, groupIsDefault: true, size: null }],
      caps: { canMockups: false, delegated: false, mockupStarted: false },
    };
    const skipped = state({ confirmed: ['copy', 'structure', 'stock', 'policy'], skipped: ['brand', 'mrp', 'occasion', 'ageGroups'] });
    const prompt = computePrompt(input({ ...ready, state: skipped }));
    expect(prompt.field).toBe('review');
    expect(prompt.progress).toEqual({ done: 7, total: 7 });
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
