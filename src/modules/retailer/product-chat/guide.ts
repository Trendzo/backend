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

/** Every required step still open, in conversation order (the first is what gets asked next). */
export function openRequired(input: GuideInput): GuideField[] {
  const { listing: l, state } = input;
  if (!l) return ['photos'];
  // Details and photos can arrive in any order: a draft with no photos yet keeps asking for
  // everything else, and the photos are requested last instead of blocking the conversation.
  const open: GuideField[] = [];
  // What the photos revealed is confirmed first, in one card, before anything else is asked.
  if (state.aiFilled.length > 0 && !done(state, 'detected')) open.push('detected');
  if (!l.categoryId) open.push('category');
  if (!l.gender) open.push('gender');
  if (!l.name.trim()) open.push('name');
  else if (!l.description?.trim() || !l.descriptionLong?.trim()) open.push('description');
  else if (!done(state, 'copy')) open.push('copy');
  // Colours, sizes, price and stock are ONE step (the variant builder): a photo cannot show any
  // of them. No colours and one size is simply a single product, so there is no "structure"
  // question. The builder's Save confirms the whole set at once.
  const multi = l.variantMode === 'color_size';
  const sizesDone = !multi || done(state, 'sizes');
  if (!sizesDone || !hasPrice(input) || !done(state, 'stock')) open.push('variantGrid');
  if (!input.caps.delegated && !done(state, 'policy')) open.push('policy');
  if (l.galleryUrls.length === 0) open.push('photos');
  return open;
}

/** The first required step that is not yet satisfied, or null when the draft is complete. */
export function firstOpenRequired(input: GuideInput): GuideField | null {
  const open = openRequired(input)[0] ?? null;
  // The confirm step is rendered by the name/description pair.
  return open === 'copy' ? 'name' : open;
}

function progress(input: GuideInput): { done: number; total: number } {
  const { listing: l, state } = input;
  const multi = l?.variantMode === 'color_size';
  const flags = [
    !!l && l.galleryUrls.length > 0,
    !!l?.categoryId,
    !!l?.gender,
    !!l && !!l.name.trim() && !!l.description?.trim() && !!l.descriptionLong?.trim() && done(state, 'copy'),
    !!l && hasPrice(input) && done(state, 'stock') && (!multi || done(state, 'sizes')),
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
    canSkipAll: false,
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
    case 'detected': {
      const n = state.analysis?.grouping === 'color_variants' ? state.analysis.colors.length : 0;
      const chips = [answer('detected', 'ok', 'Looks good')];
      if (n > 1) chips.push(answer('detected', 'single', `Not ${n} colours`));
      return build(field, input, { kind: 'detected', chips });
    }
    case 'variantGrid':
      return build(field, input, { kind: 'variantGrid', hint: 'e.g. 899, 10 each' });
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
    case 'live':
      return build('live', input, {
        kind: 'live',
        chips: [
          chip('edit:name', 'Name', { type: 'edit', field: 'name' }),
          chip('edit:price', 'Price & stock', { type: 'edit', field: 'price' }),
          chip('edit:colors', 'Colours & sizes', { type: 'edit', field: 'colors' }),
          chip('edit:description', 'Description', { type: 'edit', field: 'description' }),
          chip('edit:category', 'Category', { type: 'edit', field: 'category' }),
          chip('edit:brand', 'Brand', { type: 'edit', field: 'brand' }),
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
          chip('edit:occasion', 'Occasion', { type: 'edit', field: 'occasion' }),
          chip('edit:ageGroups', 'Age group', { type: 'edit', field: 'ageGroups' }),
        ],
      });
  }
}

/**
 * The next prompt for this draft, or the review card when nothing is left to ask. Optional
 * details (brand, MRP, occasion, age group, studio photos) are never asked one by one: the AI
 * fills what it can see, and the rest are chips on the review card.
 */
export function computePrompt(input: GuideInput): ProductChatPrompt {
  const required = firstOpenRequired(input);
  if (required) return promptFor(required, input);
  return promptFor('review', input);
}
