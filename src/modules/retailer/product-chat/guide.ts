/**
 * The guided conversation's brain: given the real state of the draft listing, decide the ONE
 * thing to ask next. Pure and deterministic — no database, no model — so the order is the
 * same every time and is unit-testable.
 *
 * The next step is always recomputed from the listing itself (never from a stored cursor),
 * so edits made outside the chat (the product editor, the web portal) are respected, and a
 * retailer who volunteers several facts in one message simply skips the questions they
 * already answered.
 */
import { AGE_RANGES } from '../listings/listings.validators.js';
import type { ReadinessResult } from '../listings/product-readiness.js';
import type { GuideField, GuideState, ProductChatPrompt, PromptChip } from './types.js';

export type GuideListing = {
  categoryId: string | null;
  gender: string | null;
  name: string;
  description: string | null;
  descriptionLong: string | null;
  galleryUrls: string[];
  listingPolicy: string | null;
  brandId: string | null;
  occasion: string[];
  ageGroups: string[];
  variantMode: string;
  draftVariantData: Record<string, unknown> | null;
};

export type GuideVariant = {
  pricePaise: number;
  compareAtPrice: number | null;
  groupIsDefault: boolean;
  size: string | null;
};

export type GuideLookups = {
  categoryLabels: Map<string, string>;
  brandNames: Map<string, string>;
  occasionTags: string[];
  sizeValues: string[];
};

export type GuideInput = {
  listing: GuideListing | null;
  variants: GuideVariant[];
  /** Named (colour) variant groups on the listing, excluding the default group. */
  colorNames: string[];
  state: GuideState;
  caps: { canMockups: boolean; delegated: boolean; mockupStarted: boolean };
  readiness: ReadinessResult | null;
  lookups: GuideLookups;
};

type Staged = {
  colors?: Array<{ name: string; sizes: Array<{ size: string; price: string; stock: string }> }>;
  basePrice?: string;
  baseMrp?: string;
};

const staged = (l: GuideListing | null): Staged => (l?.draftVariantData ?? {}) as Staged;

/** Colours the retailer has named so far (saved groups plus staged ones). */
export function knownColors(input: Pick<GuideInput, 'listing' | 'colorNames'>): string[] {
  const names = new Map<string, string>();
  for (const name of input.colorNames) if (name.trim()) names.set(name.toLowerCase(), name);
  for (const color of staged(input.listing).colors ?? [])
    if (color.name.trim()) names.set(color.name.toLowerCase(), color.name);
  return [...names.values()];
}

/** Sizes the retailer has named so far (saved variants plus staged rows). */
export function knownSizes(input: Pick<GuideInput, 'listing' | 'variants'>): string[] {
  const sizes = new Map<string, string>();
  for (const v of input.variants) if (v.size?.trim()) sizes.set(v.size.toLowerCase(), v.size);
  for (const color of staged(input.listing).colors ?? [])
    for (const size of color.sizes) if (size.size.trim()) sizes.set(size.size.toLowerCase(), size.size);
  return [...sizes.values()];
}

function hasPrice(input: GuideInput): boolean {
  const l = input.listing;
  if (!l) return false;
  const rows = staged(l).colors?.flatMap((c) => c.sizes) ?? [];
  if (rows.some((r) => !(Number(r.price) > 0))) return false; // an unpriced staged row remains
  if (input.variants.some((v) => v.pricePaise > 0)) return true;
  return Number(staged(l).basePrice) > 0;
}

const done = (state: GuideState, field: string) => state.confirmed.includes(field);
const skipped = (state: GuideState, field: string) => state.skipped.includes(field);

/** The first required step that is not yet satisfied, or null when the draft is complete. */
export function firstOpenRequired(input: GuideInput): GuideField | null {
  const { listing: l, state } = input;
  if (!l || l.galleryUrls.length === 0) return 'photos';
  if (!l.categoryId) return 'category';
  if (!l.gender) return 'gender';
  if (!l.name.trim()) return 'name';
  if (!l.description?.trim() || !l.descriptionLong?.trim()) return 'description';
  if (!done(state, 'copy')) return 'name'; // confirm step is rendered by the name/description pair
  if (!done(state, 'structure') && l.variantMode !== 'color_size') return 'structure';
  if (l.variantMode === 'color_size') {
    if (knownColors(input).length === 0 || !done(state, 'colors')) return 'colors';
    if (knownSizes(input).length === 0 || !done(state, 'sizes')) return 'sizes';
  }
  if (!hasPrice(input)) return 'price';
  if (!done(state, 'stock')) return 'stock';
  if (!input.caps.delegated && !done(state, 'policy')) return 'policy';
  return null;
}

function nextOptional(input: GuideInput): GuideField | null {
  const { listing: l, state, caps } = input;
  if (!l) return null;
  const open = (field: GuideField, filled: boolean) => !filled && !skipped(state, field);
  if (open('brand', !!l.brandId)) return 'brand';
  const hasMrp = input.variants.some((v) => v.compareAtPrice !== null) || Number(staged(l).baseMrp) > 0;
  if (open('mrp', hasMrp)) return 'mrp';
  if (open('occasion', l.occasion.length > 0)) return 'occasion';
  if (open('ageGroups', l.ageGroups.length > 0)) return 'ageGroups';
  if (caps.canMockups && open('mockups', caps.mockupStarted)) return 'mockups';
  return null;
}

/** All optional steps still open, for the "skip all" shortcut. */
function optionalOpenCount(input: GuideInput): number {
  const { listing: l, state, caps } = input;
  if (!l) return 0;
  const hasMrp = input.variants.some((v) => v.compareAtPrice !== null) || Number(staged(l).baseMrp) > 0;
  const checks: Array<[GuideField, boolean]> = [
    ['brand', !!l.brandId], ['mrp', hasMrp], ['occasion', l.occasion.length > 0],
    ['ageGroups', l.ageGroups.length > 0], ['mockups', !caps.canMockups || caps.mockupStarted],
  ];
  return checks.filter(([field, filled]) => !filled && !skipped(state, field)).length;
}

function progress(input: GuideInput): { done: number; total: number } {
  const { listing: l, state } = input;
  const flags = [
    !!l && l.galleryUrls.length > 0,
    !!l?.categoryId,
    !!l?.gender,
    !!l && !!l.name.trim() && !!l.description?.trim() && !!l.descriptionLong?.trim() && done(state, 'copy'),
    !!l && (done(state, 'structure') || l.variantMode === 'color_size'),
    !!l && hasPrice(input) && done(state, 'stock'),
    input.caps.delegated || done(state, 'policy'),
  ];
  return { done: flags.filter(Boolean).length, total: flags.length };
}

const chip = (id: string, label: string, action: PromptChip['action']): PromptChip => ({ id, label, action });
const answer = (field: GuideField, value: string | number, label = String(value)) =>
  chip(`${field}:${value}`, label, { type: 'answer', field, value });

const POLICY_CHIPS: PromptChip[] = [
  answer('policy', 'return', 'Returns allowed'),
  answer('policy', 'replace', 'Exchange only'),
  answer('policy', 'final_sale', 'Final sale'),
];

function build(
  field: GuideField,
  input: GuideInput,
  rest: Partial<Pick<ProductChatPrompt, 'kind' | 'chips' | 'browse' | 'hint'>> & { allowSkip?: boolean },
): ProductChatPrompt {
  return {
    field,
    kind: rest.kind ?? 'text',
    chips: rest.chips ?? [],
    browse: rest.browse ?? null,
    allowSkip: rest.allowSkip ?? false,
    canSkipAll: optionalOpenCount(input) > 1 && rest.allowSkip === true,
    progress: progress(input),
    hint: rest.hint ?? null,
  };
}

/** The prompt to show for `field` (also used when the retailer asks to edit a field). */
export function promptFor(field: GuideField, input: GuideInput): ProductChatPrompt {
  const { listing: l, lookups, state } = input;
  switch (field) {
    case 'photos':
      return build(field, input, { kind: 'photos' });
    case 'category': {
      const chips = state.hints.categoryIds
        .filter((id) => lookups.categoryLabels.has(id))
        .slice(0, 4)
        .map((id) => answer('category', id, lookups.categoryLabels.get(id)!));
      return build(field, input, { kind: 'choice', chips, browse: 'category' });
    }
    case 'gender':
      return build(field, input, {
        kind: 'choice',
        chips: [answer('gender', 'her', 'Her'), answer('gender', 'him', 'Him'), answer('gender', 'unisex', 'Unisex')],
      });
    case 'name':
    case 'description':
    case 'copy': {
      const complete = !!l && !!l.name.trim() && !!l.description?.trim() && !!l.descriptionLong?.trim();
      if (!complete) {
        const missingName = !l?.name.trim();
        return build(missingName ? 'name' : 'description', input, {
          kind: 'text',
          chips: l && l.galleryUrls.length > 0 ? [answer('copy', 'draft', 'Draft it from my photo')] : [],
        });
      }
      return build('copy', input, {
        kind: 'confirm',
        chips: [
          answer('copy', 'ok', 'Looks good'),
          chip('edit:name', 'Change name', { type: 'edit', field: 'name' }),
          chip('edit:description', 'Change description', { type: 'edit', field: 'description' }),
        ],
      });
    }
    case 'structure':
      return build(field, input, {
        kind: 'choice',
        chips: [
          answer('structure', 'single', 'One colour and size'),
          answer('structure', 'multi', 'Several colours or sizes'),
        ],
      });
    case 'colors': {
      const have = new Set(knownColors(input).map((c) => c.toLowerCase()));
      const chips = state.hints.colors.filter((c) => !have.has(c.toLowerCase())).slice(0, 5)
        .map((c) => answer('colors', c));
      if (have.size > 0) chips.push(answer('colors', 'done', 'That is all'));
      return build(field, input, { kind: 'list', chips, hint: 'e.g. Red, Blue, Black' });
    }
    case 'sizes': {
      const have = new Set(knownSizes(input).map((s) => s.toLowerCase()));
      const chips = lookups.sizeValues.filter((s) => !have.has(s.toLowerCase())).slice(0, 7)
        .map((s) => answer('sizes', s));
      if (have.size > 0) chips.push(answer('sizes', 'done', 'That is all'));
      return build(field, input, { kind: 'list', chips, hint: 'e.g. S, M, L' });
    }
    case 'price':
      return build(field, input, { kind: 'number', hint: 'Selling price in rupees, e.g. 899' });
    case 'stock':
      return build(field, input, {
        kind: 'number',
        chips: [answer('stock', 5), answer('stock', 10), answer('stock', 20), answer('stock', 50)],
        hint: 'Pieces in stock, e.g. 10',
      });
    case 'policy':
      return build(field, input, { kind: 'choice', chips: POLICY_CHIPS });
    case 'brand': {
      const chips = state.hints.brandIds
        .filter((id) => lookups.brandNames.has(id))
        .slice(0, 4)
        .map((id) => answer('brand', id, lookups.brandNames.get(id)!));
      return build(field, input, { kind: 'choice', chips, browse: 'brand', allowSkip: true });
    }
    case 'mrp':
      return build(field, input, { kind: 'number', allowSkip: true, hint: 'Original price before discount, e.g. 1299' });
    case 'occasion':
      return build(field, input, {
        kind: 'list', allowSkip: true,
        chips: lookups.occasionTags.slice(0, 8).map((t) => answer('occasion', t)),
      });
    case 'ageGroups':
      return build(field, input, {
        kind: 'list', allowSkip: true,
        chips: AGE_RANGES.map((a) => answer('ageGroups', a)),
      });
    case 'mockups':
      return build(field, input, {
        kind: 'choice', allowSkip: true,
        chips: [
          answer('mockups', 'without_model', 'Product shots'),
          answer('mockups', 'with_model_her', 'On her model'),
          answer('mockups', 'with_model_him', 'On him model'),
        ],
      });
    case 'review':
      return build('review', input, {
        kind: 'review',
        chips: [
          chip('edit:name', 'Name', { type: 'edit', field: 'name' }),
          chip('edit:category', 'Category', { type: 'edit', field: 'category' }),
          chip('edit:price', 'Price', { type: 'edit', field: 'price' }),
          chip('edit:stock', 'Stock', { type: 'edit', field: 'stock' }),
          chip('edit:brand', 'Brand', { type: 'edit', field: 'brand' }),
        ],
      });
  }
}

/** The next prompt for this draft, or the review card when nothing is left to ask. */
export function computePrompt(input: GuideInput): ProductChatPrompt {
  const required = firstOpenRequired(input);
  if (required) return promptFor(required, input);
  const optional = nextOptional(input);
  if (optional) return promptFor(optional, input);
  return promptFor('review', input);
}
