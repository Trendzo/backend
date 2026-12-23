/**
 * Step 2 of a chat turn: write what the retailer said (or tapped) to the draft listing,
 * through the same listing services the app and web use — so every rule (store active,
 * template/variant constraints, SKU uniqueness, sanitising) is enforced in one place.
 *
 * Contract with the route: the draft is created and linked to the chat session in ONE
 * transaction (`createListing`'s `inTx`), so a later failure can never leave an unlinked
 * draft behind for the next message to duplicate. Every write is preceded by an abort
 * check, so a turn that timed out makes no further changes.
 */
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { productChatSessions, productListings, variantGroups, variants } from '@/db/schema/index.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { generateProductCopy } from '@/shared/ai-catalog/product-copy.js';
import {
  createGroup, createGroupVariant, createListing, deleteGroup, deleteVariant, patchListing, patchVariant,
  upsertDefaultVariant,
} from '../listings/listings.controller.js';
import {
  AGE_RANGES, CreateGroupBody, CreateGroupVariantBody, CreateListingBody, DefaultVariantBody,
  PatchListingBody, PatchVariantBody,
} from '../listings/listings.validators.js';
import { planFromAnalysis, type AnalysisResult, type PhotoAnalysis, type PhotoPlan } from './analyze.js';
import { brandCandidates, categoryCandidates } from './context.js';
import { MockupBody, queueSessionMockup } from './mockups.js';
import { exactCategory, pickCategory } from './categorize.js';
import { resolveText, type Candidate } from './resolve.js';
import type { Understanding } from './understand.js';
import type { ChatAction, GuideField, GuideState } from './types.js';

type Auth = AccessTokenPayload;
type Listing = typeof productListings.$inferSelect;
type Row = NonNullable<Understanding['variantRows']>[number];

const OPTIONAL_FIELDS: GuideField[] = ['brand', 'mrp', 'occasion', 'ageGroups', 'mockups'];

export type ApplyInput = {
  auth: Auth;
  sessionId: string;
  listingId: string | null;
  mockupJobId: string | null;
  guide: GuideState;
  /** The step the assistant was on when the retailer answered. */
  currentField: GuideField;
  message: string;
  imageUrls: string[];
  action: ChatAction | null;
  understood: Understanding | null;
  /** What the photo analysis found this turn (null when it did not run or could not read the photos). */
  analysis: AnalysisResult | null;
  signal: AbortSignal;
  /** Live product: collect what the retailer asked for into `guide.pending` instead of writing it. */
  stage?: boolean;
  /** Apply these previously staged facts (and `imageUrls` as the staged photos) instead of reading the message. */
  factsOverride?: Record<string, unknown> | null;
};

export type ApplyOutput = {
  listingId: string | null;
  mockupJobId: string | null;
  guide: GuideState;
  /** English fragments of what was saved, for the acknowledgement ("price ₹899"). */
  saved: string[];
  /** Extra sentences for the reply (a clarification, a partial failure). */
  notes: string[];
  succeeded: boolean;
};

/** One normalised bundle of facts, whether they came from a chip tap or from the model. */
type Facts = {
  name?: string; description?: string; descriptionLong?: string;
  categoryId?: string; brandId?: string; gender?: 'her' | 'him' | 'unisex';
  listingPolicy?: 'return' | 'replace' | 'final_sale';
  occasion?: string[]; ageGroups?: string[]; hsn?: string;
  priceRupees?: number; mrpRupees?: number; stock?: number; sku?: string; size?: string;
  colorNames?: string[]; sizeNames?: string[]; variantRows?: Row[];
  structure?: 'single' | 'multi';
  generateMockups?: { mode: 'without_model' | 'with_model'; modelGender?: 'her' | 'him' };
  draftCopy?: boolean;
  /** Variant builder: the colours to keep (with hex / photos). Anything not listed is removed. */
  variantSet?: { colors: Array<{ name: string; hex?: string | undefined; imageUrls?: string[] | undefined }> };
  /** The retailer said "not several colours": drop the colours the photos suggested. */
  collapseColors?: boolean;
  /** Steps this turn settles (a tap on "That is all", "Looks good", an explicit list …). */
  confirm: string[];
};

const unique = (values: string[]) => [...new Map(values.map((v) => [v.trim().toLowerCase(), v.trim()])).values()].filter(Boolean);
const rupees = (n: number) => `₹${Number.isInteger(n) ? n : n.toFixed(2)}`;
const toNumber = (v: string | number) => (typeof v === 'number' ? v : Number(String(v).replace(/[,₹\s]/g, '')));

function factsFromAction(action: ChatAction, guide: GuideState, notes: string[]): Facts {
  const f: Facts = { confirm: [] };
  if (action.type !== 'answer') return f;
  const { field, value } = action;
  const text = String(value);
  switch (field) {
    case 'category': f.categoryId = text; break;
    case 'gender': if (['her', 'him', 'unisex'].includes(text)) f.gender = text as NonNullable<Facts['gender']>; break;
    case 'name': f.name = text; break;
    case 'description': f.description = text; break;
    case 'detected':
      if (text === 'ok' || text === 'single') f.confirm.push('detected', 'copy', 'structure', 'colors');
      if (text === 'single') f.collapseColors = true;
      break;
    case 'copy':
      if (text === 'ok') f.confirm.push('copy');
      else if (text === 'draft') f.draftCopy = true;
      break;
    case 'structure':
      if (text === 'single' || text === 'multi') f.structure = text;
      break;
    case 'colors':
      if (text === 'done') f.confirm.push('colors'); else f.colorNames = [text];
      break;
    case 'sizes':
      if (text === 'done') f.confirm.push('sizes'); else f.sizeNames = [text];
      break;
    case 'price': f.priceRupees = toNumber(value); break;
    case 'stock': f.stock = toNumber(value); break;
    case 'mrp': f.mrpRupees = toNumber(value); break;
    case 'policy':
      if (['return', 'replace', 'final_sale'].includes(text)) f.listingPolicy = text as NonNullable<Facts['listingPolicy']>;
      break;
    case 'brand': f.brandId = text; break;
    case 'occasion': f.occasion = [text]; break;
    case 'ageGroups': if ((AGE_RANGES as readonly string[]).includes(text)) f.ageGroups = [text]; break;
    case 'mockups':
      if (text === 'without_model') f.generateMockups = { mode: 'without_model' };
      else if (text === 'with_model_her') f.generateMockups = { mode: 'with_model', modelGender: 'her' };
      else if (text === 'with_model_him') f.generateMockups = { mode: 'with_model', modelGender: 'him' };
      break;
    default:
      notes.push('That option is not available right now.');
  }
  if (guide.focus) f.confirm.push('focus');
  return f;
}

/** Resolve the model's plain-English category/brand text to real rows; park ambiguity as chips. */
async function factsFromUnderstanding(
  u: Understanding, guide: GuideState, listing: Listing | null, labels: Map<string, string>,
  notes: string[], signal: AbortSignal | undefined,
): Promise<Facts> {
  const f: Facts = { confirm: [] };
  const pickedHints = (options: Candidate[]) => {
    guide.hints.categoryIds = [...new Set(options.map((o) => o.id))].slice(0, 4);
    for (const o of options) labels.set(o.id, o.label);
  };
  if (u.name) f.name = u.name;
  if (u.description) f.description = u.description;
  if (u.descriptionLong) f.descriptionLong = u.descriptionLong;
  if (u.gender) f.gender = u.gender;
  if (u.listingPolicy) f.listingPolicy = u.listingPolicy;
  if (u.occasion?.length) f.occasion = u.occasion;
  if (u.ageGroups?.length) f.ageGroups = u.ageGroups;
  if (u.priceRupees !== undefined) f.priceRupees = u.priceRupees;
  if (u.mrpRupees !== undefined) f.mrpRupees = u.mrpRupees;
  if (u.stock !== undefined) f.stock = u.stock;
  if (u.sku) f.sku = u.sku;
  if (u.hsn) f.hsn = u.hsn;
  if (u.size) f.size = u.size;
  if (u.colorNames?.length) { f.colorNames = u.colorNames; f.confirm.push('colors'); }
  if (u.sizeNames?.length) { f.sizeNames = u.sizeNames; f.confirm.push('sizes'); }
  if (u.variantRows?.length) f.variantRows = u.variantRows;
  if (u.generateMockups) {
    f.generateMockups = { mode: u.mockupMode ?? 'without_model', ...(u.modelGender && { modelGender: u.modelGender }) };
  }
  const genderHint = u.gender ?? listing?.gender ?? guide.hints.gender;
  if (u.categoryText) {
    const candidates = await categoryCandidates();
    const exact = exactCategory(u.categoryText, candidates);
    if (exact) f.categoryId = exact.id;
    else {
      const picked = await pickCategory({ text: u.categoryText, genderHint: genderHint ?? null, candidates, signal });
      if (picked?.best) {
        f.categoryId = picked.best.id;
      } else if (picked) {
        // The model looked and nothing fits: do not guess, send the retailer to the full list.
        notes.push(`I could not find a category for "${u.categoryText}". Please choose one from the list.`);
      } else {
        const found = resolveText(u.categoryText, candidates, genderHint);
        if (found.match) f.categoryId = found.match.id;
        else if (found.options.length) pickedHints(found.options);
      }
      if (picked?.alternatives.length && !f.categoryId) pickedHints(picked.alternatives);
    }
  }
  if (u.brandText) {
    const found = resolveText(u.brandText, await brandCandidates());
    if (found.match) f.brandId = found.match.id;
    else if (found.options.length) guide.hints.brandIds = found.options.map((o) => o.id);
  }
  return f;
}

/** The sizes / price / stock grid becomes one bundle of facts the normal pipeline already applies. */
/** The variant builder's Save: the whole colour × size set, with a price and stock per cell. */
function factsFromVariants(action: Extract<ChatAction, { type: 'variants' }>, listing: Listing | null): Facts {
  const f: Facts = { confirm: ['sizes', 'stock', 'structure', 'colors'] };
  const colors = unique(action.colors.map((c) => c.name));
  const sizes = unique(action.rows.map((r) => r.size).filter(Boolean));
  if (colors.length === 0 && sizes.length <= 1 && listing?.variantMode !== 'color_size') {
    const row = action.rows[0]!;
    f.priceRupees = row.priceRupees;
    if (row.mrpRupees !== undefined) f.mrpRupees = row.mrpRupees;
    f.stock = row.stock;
    if (sizes[0]) f.size = sizes[0];
    f.structure = 'single';
    return f;
  }
  f.structure = 'multi';
  f.variantRows = action.rows.map((r) => ({
    color: r.color, size: r.size, priceRupees: r.priceRupees,
    ...(r.mrpRupees !== undefined && { mrpRupees: r.mrpRupees }), stock: r.stock,
  }));
  f.variantSet = { colors: action.colors.map((c) => ({ name: c.name, hex: c.hex, imageUrls: c.imageUrls })) };
  return f;
}

/** One plain sentence per thing a turn changes, keyed so a later change to the same field replaces it. */
function describeFacts(f: Facts, labels: Map<string, string>, photoCount: number): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (f.name !== undefined) out.push(['name', `Name: ${f.name}`]);
  if (f.description !== undefined) out.push(['description', 'New description']);
  if (f.categoryId) out.push(['category', `Category: ${labels.get(f.categoryId) ?? 'changed'}`]);
  if (f.gender) out.push(['gender', `For: ${f.gender === 'her' ? 'women' : f.gender === 'him' ? 'men' : 'everyone'}`]);
  if (f.brandId) out.push(['brand', 'Brand changed']);
  if (f.listingPolicy) out.push(['policy', `Return policy: ${f.listingPolicy.replace('_', ' ')}`]);
  if (f.occasion) out.push(['occasion', `Occasion: ${f.occasion.join(', ')}`]);
  if (f.ageGroups) out.push(['ageGroups', `Age: ${f.ageGroups.join(', ')}`]);
  if (f.priceRupees !== undefined) out.push(['price', `Price: ${rupees(f.priceRupees)}`]);
  if (f.mrpRupees !== undefined) out.push(['mrp', `MRP: ${rupees(f.mrpRupees)}`]);
  if (f.stock !== undefined) out.push(['stock', `Stock: ${f.stock}`]);
  if (f.variantRows?.length) {
    const colorCount = unique(f.variantRows.map((r) => r.color ?? '').filter(Boolean)).length;
    out.push(['variants', `Colours and sizes: ${f.variantRows.length} variant${f.variantRows.length === 1 ? '' : 's'}${colorCount ? ` in ${colorCount} colour${colorCount === 1 ? '' : 's'}` : ''}`]);
  } else if (f.colorNames?.length || f.sizeNames?.length) {
    out.push(['variants', `Colours and sizes: ${[...(f.colorNames ?? []), ...(f.sizeNames ?? [])].join(', ')}`]);
  }
  if (photoCount) out.push(['photos', `${photoCount} new photo${photoCount === 1 ? '' : 's'}`]);
  return out;
}

function mergeFacts(previous: Record<string, unknown>, next: Facts): Record<string, unknown> {
  const out: Record<string, unknown> = { ...previous };
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined) continue;
    if (key === 'confirm') out['confirm'] = [...new Set([...((previous['confirm'] as string[] | undefined) ?? []), ...(value as string[])])];
    else out[key] = value;
  }
  return out;
}

async function factsFromGrid(action: Extract<ChatAction, { type: 'grid' }>, listing: Listing | null): Promise<Facts> {
  const f: Facts = { confirm: ['sizes', 'stock', 'structure', 'colors'] };
  const sizes = unique(action.sizes);
  const colors = listing ? unique((await loadCombos(listing)).map((c) => c.color)).filter(Boolean) : [];
  const stockFor = (color: string, size: string): number => {
    if (typeof action.stock === 'number') return action.stock;
    const byColor = Object.entries(action.stock).find(([k]) => k.trim().toLowerCase() === color.toLowerCase())?.[1];
    return Object.entries(byColor ?? {}).find(([k]) => k.trim().toLowerCase() === size.toLowerCase())?.[1] ?? 0;
  };
  const multi = listing?.variantMode === 'color_size' || sizes.length > 1 || colors.length > 0;
  if (!multi) {
    f.priceRupees = action.priceRupees;
    if (action.mrpRupees !== undefined) f.mrpRupees = action.mrpRupees;
    f.stock = stockFor('', sizes[0] ?? '');
    if (sizes.length === 1) f.size = sizes[0]!;
    return f;
  }
  if (sizes.length) f.sizeNames = sizes;
  f.variantRows = (colors.length ? colors : ['']).flatMap((color) => (sizes.length ? sizes : ['']).map((size) => ({
    color, size, priceRupees: action.priceRupees,
    ...(action.mrpRupees !== undefined && { mrpRupees: action.mrpRupees }),
    stock: stockFor(color, size),
  })));
  return f;
}

/**
 * What the photos revealed, written into every field the retailer has not already filled.
 * Returns the names of the fields the AI filled (shown with an "AI" tag in the app).
 */
async function factsFromAnalysis(
  a: PhotoAnalysis, facts: Facts, listing: Listing | null, guide: GuideState,
  labels: Map<string, string>, notes: string[], signal: AbortSignal | undefined, colorsApply: boolean,
): Promise<string[]> {
  const filled: string[] = [];
  const blank = (v: string | null | undefined) => !v?.trim();
  if (a.name && blank(listing?.name) && facts.name === undefined) { facts.name = a.name; filled.push('name'); }
  if (a.description && blank(listing?.description) && facts.description === undefined) {
    facts.description = a.description; filled.push('description');
  }
  if (a.descriptionLong && blank(listing?.descriptionLong) && facts.descriptionLong === undefined) {
    facts.descriptionLong = a.descriptionLong;
  }
  if (a.gender && !listing?.gender && facts.gender === undefined) { facts.gender = a.gender; filled.push('gender'); }
  if (a.occasion?.length && !listing?.occasion.length && !facts.occasion) { facts.occasion = a.occasion; filled.push('occasion'); }
  if (a.ageGroups?.length && !listing?.ageGroups.length && !facts.ageGroups) { facts.ageGroups = a.ageGroups; filled.push('ageGroups'); }
  const needCategory = !listing?.categoryId && facts.categoryId === undefined && !!a.categoryText;
  const needBrand = !listing?.brandId && facts.brandId === undefined && !!a.brandText;
  if (needCategory || needBrand) {
    const resolved = await factsFromUnderstanding(
      { ...(needCategory && { categoryText: a.categoryText }), ...(needBrand && { brandText: a.brandText }),
        ...(a.gender && { gender: a.gender }) } as Understanding,
      guide, listing, labels, notes, signal,
    );
    if (resolved.categoryId) { facts.categoryId = resolved.categoryId; filled.push('category'); }
    if (resolved.brandId) { facts.brandId = resolved.brandId; filled.push('brand'); }
  }
  if (colorsApply) filled.push('colors');
  return filled;
}

/** Photo-derived suggestions become chips only; nothing here is saved. */
async function learnHints(u: Understanding, guide: GuideState, listing: Listing | null) {
  if (!listing?.categoryId && u.suggestedCategoryTexts?.length) {
    const candidates = await categoryCandidates();
    const ids: string[] = [];
    for (const text of u.suggestedCategoryTexts) {
      const found = resolveText(text, candidates, u.suggestedGender ?? guide.hints.gender);
      for (const option of found.options.slice(0, 2)) if (!ids.includes(option.id)) ids.push(option.id);
    }
    if (ids.length) guide.hints.categoryIds = ids.slice(0, 4);
  }
  if (u.suggestedBrandText) {
    const found = resolveText(u.suggestedBrandText, await brandCandidates());
    if (found.match) guide.hints.brandIds = [found.match.id];
  }
  if (u.suggestedColors?.length) guide.hints.colors = unique(u.suggestedColors).slice(0, 6);
  if (u.suggestedGender) guide.hints.gender = u.suggestedGender;
}

type StagedColor = {
  name: string; colorHex?: string;
  sizes: Array<{ size: string; sku: string; price: string; mrp?: string; stock: string; imageUrls: string[] }>;
};

type Combo = { color: string; size: string; pricePaise: number | null; mrpPaise: number | null; stock: number | null };

/** Every colour × size the draft knows: saved variants first, then still-unpriced staged rows. */
async function loadCombos(listing: Listing): Promise<Combo[]> {
  const [groups, saved] = await Promise.all([
    db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listing.id) }),
    db.query.variants.findMany({ where: eq(variants.listingId, listing.id) }),
  ]);
  // A price-0 variant is the draft's unpriced placeholder, not a colour × size the retailer gave.
  const combos: Combo[] = saved.filter((v) => v.pricePaise > 0).map((v) => ({
    color: groups.find((g) => g.id === v.groupId && !g.isDefault)?.name ?? '',
    size: v.attributes?.size ?? '',
    pricePaise: v.pricePaise, mrpPaise: v.compareAtPrice, stock: v.stock,
  }));
  const staged = (listing.draftVariantData as { colors?: StagedColor[] } | null)?.colors ?? [];
  for (const color of staged) {
    for (const size of color.sizes) {
      combos.push({
        color: color.name, size: size.size,
        pricePaise: Number(size.price) > 0 ? Math.round(Number(size.price) * 100) : null,
        mrpPaise: Number(size.mrp) > 0 ? Math.round(Number(size.mrp) * 100) : null,
        stock: size.stock === '' ? null : Number(size.stock),
      });
    }
  }
  return combos;
}

/**
 * Colours and sizes named by the retailer become a colour × size grid of staged rows. Nothing
 * becomes a real variant until it has a price — the listing stays honestly "unfinished".
 */
async function stageGrid(auth: Auth, listing: Listing, colorNames: string[], sizeNames: string[]) {
  if (listing.variantMode === 'custom') {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product uses custom options. Open the product editor to finish its variants.');
  }
  // The unpriced placeholder (price 0) is not a variant the retailer configured.
  const savedVariants = (await db.query.variants.findMany({ where: eq(variants.listingId, listing.id) }))
    .filter((v) => v.pricePaise > 0);
  if (listing.variantMode === 'single' && savedVariants.length) {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product already has a single variant. Open the product editor to change its variant structure.');
  }
  const combos = await loadCombos(listing);
  const colors = unique([...combos.map((c) => c.color), ...colorNames]);
  const sizes = unique([...combos.map((c) => c.size), ...sizeNames]);
  const realColors = colors.filter(Boolean);
  const effectiveColors = realColors.length ? realColors : [''];
  const effectiveSizes = sizes.length ? sizes : [''];
  const have = new Set(combos.filter((c) => c.pricePaise !== null).map((c) => `${c.color.toLowerCase()}|${c.size.toLowerCase()}`));
  const previous = (listing.draftVariantData ?? {}) as { colors?: StagedColor[]; [key: string]: unknown };
  // Photos the colour was given when it was detected must survive the placeholder row being replaced.
  const photosOf = (name: string) => (previous.colors ?? [])
    .find((c) => c.name.toLowerCase() === name.toLowerCase())?.sizes.find((s) => s.imageUrls.length)?.imageUrls ?? [];
  const pricedStaged = (previous.colors ?? []).map((c) => ({
    ...c, sizes: c.sizes.filter((s) => Number(s.price) > 0),
  }));
  const next: StagedColor[] = [];
  for (const colorName of effectiveColors) {
    const existing = pricedStaged.find((c) => c.name.toLowerCase() === colorName.toLowerCase());
    const sizeRows = existing ? [...existing.sizes] : [];
    for (const sizeName of effectiveSizes) {
      if (have.has(`${colorName.toLowerCase()}|${sizeName.toLowerCase()}`)) continue;
      if (sizeRows.some((s) => s.size.toLowerCase() === sizeName.toLowerCase())) continue;
      // Carry a price/stock over from an unpriced placeholder so nothing the retailer said is lost.
      const placeholder = (previous.colors ?? []).flatMap((c) => c.sizes).find((s) => s.size === '' || s.price === '');
      sizeRows.push({
        size: sizeName, sku: '', price: placeholder?.price ?? '', stock: placeholder?.stock ?? '0',
        imageUrls: photosOf(colorName),
      });
    }
    if (sizeRows.length) next.push({ name: colorName, ...(existing?.colorHex && { colorHex: existing.colorHex }), sizes: sizeRows });
  }
  const remaining = { ...previous, colors: next };
  await patchListing({ auth, id: listing.id, body: PatchListingBody.parse({
    variantMode: 'color_size', draftVariantData: next.length ? remaining : null,
  }) });
}

/** Promote staged rows with a price to real variants; keep the rest staged. */
async function applyGroupedRows(auth: Auth, listingId: string, rows: Row[], set?: Facts['variantSet']) {
  const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
  if (!listing) throw AppError.notFound('Product draft not found');
  if (listing.variantMode === 'custom') {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product uses custom options. Open the product editor to finish its variants.');
  }
  const savedVariants = (await db.query.variants.findMany({ where: eq(variants.listingId, listingId) }))
    .filter((v) => v.pricePaise > 0);
  if (listing.variantMode === 'single' && savedVariants.length) {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product already has a single variant. Open the product editor to change its variant structure.');
  }
  const previous = (listing.draftVariantData ?? {}) as { colors?: StagedColor[]; [key: string]: unknown };
  const colors: StagedColor[] = (previous.colors ?? []).map((color) => ({
    name: color.name, ...(color.colorHex && { colorHex: color.colorHex }),
    sizes: color.sizes.map((size) => ({ ...size })),
  }));
  // The variant builder sends the complete set: colours/sizes it no longer lists are dropped, and
  // each colour takes the hex and photos it was given.
  const keepKey = (color: string, size: string) => `${color.trim().toLowerCase()}|${size.trim().toLowerCase()}`;
  const keep = new Set(rows.map((r) => keepKey(r.color ?? '', r.size ?? '')));
  const meta = (name: string) => set?.colors.find((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (set) {
    for (let i = colors.length - 1; i >= 0; i--) {
      const color = colors[i]!;
      color.sizes = color.sizes.filter((s) => keep.has(keepKey(color.name, s.size)));
      if (!color.sizes.length) colors.splice(i, 1);
    }
  }
  for (const row of rows) {
    const colorName = row.color?.trim() ?? '';
    const sizeName = row.size?.trim() ?? '';
    let color = colors.find((c) => c.name.toLowerCase() === colorName.toLowerCase());
    if (!color) { color = { name: colorName, sizes: [] }; colors.push(color); }
    let size = color.sizes.find((s) => s.size.toLowerCase() === sizeName.toLowerCase());
    if (!size) {
      size = { size: sizeName, sku: '', price: '', stock: '0', imageUrls: [] };
      color.sizes.push(size);
    }
    if (row.sku !== undefined) size.sku = row.sku;
    if (row.priceRupees !== undefined) size.price = String(row.priceRupees);
    if (row.mrpRupees !== undefined) size.mrp = String(row.mrpRupees);
    if (row.stock !== undefined) size.stock = String(row.stock);
  }
  if (set) {
    for (const color of colors) {
      const m = meta(color.name);
      if (m?.hex && /^#[0-9a-fA-F]{6}$/.test(m.hex)) color.colorHex = m.hex;
      if (m?.imageUrls) for (const size of color.sizes) size.imageUrls = [...m.imageUrls];
    }
  }
  await patchListing({ auth, id: listingId, body: PatchListingBody.parse({
    variantMode: 'color_size', draftVariantData: { ...previous, colors },
  }) });

  const incomplete: StagedColor[] = [];
  const groupsByName = new Map(
    (await db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listingId) }))
      .map((g) => [g.name.toLowerCase(), g]),
  );
  for (const color of colors) {
    const pendingSizes: StagedColor['sizes'] = [];
    for (const size of color.sizes) {
      const pricePaise = Math.round(Number(size.price) * 100);
      if (!(pricePaise > 0) || (!color.name && !size.size)) { pendingSizes.push(size); continue; }
      const mrpPaise = size.mrp ? Math.round(Number(size.mrp) * 100) : undefined;
      let group = color.name ? groupsByName.get(color.name.toLowerCase()) : undefined;
      if (color.name && !group) {
        group = (await createGroup({ auth, listingId, body: CreateGroupBody.parse({
          name: color.name, ...(color.colorHex && { colorHex: color.colorHex }),
        }) })).data;
        groupsByName.set(color.name.toLowerCase(), group);
      }
      if (!color.name) {
        group = await db.query.variantGroups.findFirst({
          where: and(eq(variantGroups.listingId, listingId), eq(variantGroups.isDefault, true)),
        });
      }
      if (!group) throw AppError.internal('Variant group not found');
      const current = await db.query.variants.findMany({ where: eq(variants.groupId, group.id) });
      const existing = current.find((v) => (v.attributes.size ?? '').toLowerCase() === size.size.toLowerCase());
      if (existing) {
        await patchVariant({ auth, id: existing.id, body: PatchVariantBody.parse({
          pricePaise, ...(mrpPaise !== undefined && { compareAtPrice: mrpPaise }),
          ...(size.sku && { sku: size.sku }), stock: Number(size.stock),
          ...(set && meta(color.name)?.imageUrls && { imageUrls: size.imageUrls }),
        }) });
      } else {
        await createGroupVariant({ auth, listingId, groupId: group.id, body: CreateGroupVariantBody.parse({
          ...(size.size && { size: size.size }),
          pricePaise, ...(mrpPaise !== undefined && { compareAtPrice: mrpPaise }),
          ...(size.sku && { sku: size.sku }), stock: Number(size.stock), imageUrls: size.imageUrls,
        }) });
      }
    }
    if (pendingSizes.length) incomplete.push({ ...color, sizes: pendingSizes });
  }
  if (set) await pruneVariants(auth, listingId, keep, keepKey);
  const remaining = { ...previous };
  if (incomplete.length) remaining.colors = incomplete; else delete remaining.colors;
  await patchListing({ auth, id: listingId, body: PatchListingBody.parse({
    draftVariantData: Object.keys(remaining).length ? remaining : null,
  }) });
}

/** Remove saved colours and sizes that the variant builder no longer lists. */
async function pruneVariants(
  auth: Auth, listingId: string, keep: Set<string>, keepKey: (color: string, size: string) => string,
) {
  const groups = await db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listingId) });
  const keptColors = new Set([...keep].map((k) => k.split('|')[0]!));
  for (const group of groups.filter((g) => !g.isDefault && !keptColors.has(g.name.trim().toLowerCase()))) {
    await deleteGroup({ auth, id: group.id });
  }
  const remainingGroups = new Map((await db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listingId) }))
    .map((g) => [g.id, g]));
  for (const v of await db.query.variants.findMany({ where: eq(variants.listingId, listingId) })) {
    if (!(v.pricePaise > 0)) continue; // the unpriced placeholder is not the retailer's
    const group = remainingGroups.get(v.groupId ?? '');
    if (!group) continue;
    if (!keep.has(keepKey(group.isDefault ? '' : group.name, v.attributes?.size ?? ''))) await deleteVariant({ auth, id: v.id });
  }
}

/** Single-variant products: merge price/SKU/stock/size into staged data, promote once priced. */
async function applySingleVariant(auth: Auth, listingId: string, listing: Listing, e: Facts) {
  const previous = (listing.draftVariantData ?? {}) as {
    basePrice?: string; baseMrp?: string;
    single?: { sku?: string; size?: string; stock?: string; imageUrls?: string[] };
  };
  const variant = await db.query.variants.findFirst({ where: eq(variants.listingId, listingId) });
  const pricePaise = e.priceRupees !== undefined ? Math.round(e.priceRupees * 100)
    : previous.basePrice ? Math.round(Number(previous.basePrice) * 100) : variant?.pricePaise;
  const mrpPaise = e.mrpRupees !== undefined ? Math.round(e.mrpRupees * 100)
    : previous.baseMrp ? Math.round(Number(previous.baseMrp) * 100) : variant?.compareAtPrice;
  const sku = e.sku ?? previous.single?.sku ?? variant?.sku ?? undefined;
  const size = e.size ?? previous.single?.size ?? variant?.attributes.size;
  const stock = e.stock ?? (previous.single?.stock !== undefined ? Number(previous.single.stock) : variant?.stock ?? 0);
  const imageUrls = variant?.imageUrls ?? previous.single?.imageUrls ?? [];
  const touched = e.priceRupees !== undefined || e.mrpRupees !== undefined || e.sku !== undefined ||
    e.stock !== undefined || e.size !== undefined || !!previous.single || !!previous.basePrice;
  if (!touched) return;
  await patchListing({ auth, id: listingId, body: PatchListingBody.parse({
    draftVariantData: {
      ...previous,
      basePrice: pricePaise ? String(pricePaise / 100) : previous.basePrice ?? '',
      baseMrp: mrpPaise ? String(mrpPaise / 100) : previous.baseMrp ?? '',
      single: { sku: sku ?? '', size: size ?? '', stock: String(stock), imageUrls },
    },
  }) });
  if (!pricePaise || !Number.isFinite(pricePaise)) return;
  const saved = await upsertDefaultVariant({ auth, listingId, body: DefaultVariantBody.parse({
    pricePaise, ...(mrpPaise !== null && mrpPaise !== undefined && { compareAtPrice: mrpPaise }),
    ...(sku && { sku }), stock, imageUrls,
  }) });
  if (!saved.data) throw AppError.internal('Variant save returned no row');
  if (size) await patchVariant({ auth, id: saved.data.id, body: PatchVariantBody.parse({ size }) });
  const remaining: Record<string, unknown> = { ...previous };
  delete remaining['basePrice']; delete remaining['baseMrp']; delete remaining['single'];
  await patchListing({ auth, id: listingId, body: PatchListingBody.parse({
    draftVariantData: Object.keys(remaining).length ? remaining : null,
  }) });
}

/** "Same price / stock for every colour and size": fan one number out over the whole grid. */
async function applyUniform(auth: Auth, listing: Listing, e: Facts) {
  const combos = await loadCombos(listing);
  if (!combos.length) return false;
  const rows: Row[] = combos.map((c) => ({
    color: c.color, size: c.size,
    ...(e.priceRupees !== undefined ? { priceRupees: e.priceRupees }
      : c.pricePaise ? { priceRupees: c.pricePaise / 100 } : {}),
    ...(e.mrpRupees !== undefined ? { mrpRupees: e.mrpRupees }
      : c.mrpPaise ? { mrpRupees: c.mrpPaise / 100 } : {}),
    ...(e.stock !== undefined ? { stock: e.stock } : c.stock !== null ? { stock: c.stock } : {}),
  }));
  await applyGroupedRows(auth, listing.id, rows);
  return true;
}

/** A first draft from the photo: name and descriptions, filling only what is still blank. */
async function draftCopy(listingId: string, listing: Listing, photos: string[], prompt: string, auth: Auth) {
  if (!photos.length) return { drafted: false, failed: false };
  if (listing.name.trim() && listing.description?.trim() && listing.descriptionLong?.trim()) {
    return { drafted: false, failed: false };
  }
  try {
    const copy = await generateProductCopy({ mode: 'without_model', apparelImageUrls: photos, prompt });
    if (!copy) return { drafted: false, failed: true };
    const patch = {
      ...(!listing.name.trim() && copy.name && { name: copy.name }),
      ...(!listing.description?.trim() && copy.description && { description: copy.description }),
      ...(!listing.descriptionLong?.trim() && copy.descriptionLong && { descriptionLong: copy.descriptionLong }),
    };
    if (!Object.keys(patch).length) return { drafted: false, failed: false };
    await patchListing({ auth, id: listingId, body: PatchListingBody.parse(patch) });
    return { drafted: true, failed: false };
  } catch {
    return { drafted: false, failed: true };
  }
}

export async function applyTurn(input: ApplyInput): Promise<ApplyOutput> {
  const guard = () => input.signal.throwIfAborted();
  const guide: GuideState = structuredClone(input.guide);
  const saved: string[] = [];
  const notes: string[] = [];
  const labels = new Map<string, string>();
  let listingId = input.listingId;
  let mockupJobId = input.mockupJobId;
  const u = input.understood;
  if (u?.language) guide.language = u.language;

  let listing = listingId
    ? await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? null
    : null;

  // --- Non-write actions ---------------------------------------------------------------
  const action = input.action;
  if (action?.type === 'skip_all') {
    guide.skipped = [...new Set([...guide.skipped, ...OPTIONAL_FIELDS])];
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }
  if (action?.type === 'skip') {
    if (OPTIONAL_FIELDS.includes(action.field)) guide.skipped = [...new Set([...guide.skipped, action.field])];
    else notes.push('That step cannot be skipped because it is needed to publish.');
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }
  if (action?.type === 'edit') {
    guide.focus = action.field;
    // Re-asking a settled step must reopen it.
    guide.confirmed = guide.confirmed.filter((f) => f !== (action.field === 'name' || action.field === 'description' ? 'copy' : action.field));
    if (action.field === 'colors') guide.confirmed = guide.confirmed.filter((f) => f !== 'colors');
    // Sizes, price and stock are one combined step: reopen it whichever part was asked for.
    if (['price', 'stock', 'sizes'].includes(action.field)) guide.confirmed = guide.confirmed.filter((f) => f !== 'stock' && f !== 'sizes');
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }

  // --- Collect facts ---------------------------------------------------------------------
  let facts: Facts = { confirm: [] };
  const plan: PhotoPlan | null = input.analysis && !input.factsOverride && !input.stage
    ? planFromAnalysis(input.analysis.analysis, input.analysis.urls) : null;
  if (input.factsOverride) facts = structuredClone(input.factsOverride) as unknown as Facts;
  else if (action?.type === 'answer') facts = factsFromAction(action, guide, notes);
  else if (action?.type === 'variants') {
    facts = factsFromVariants(action, listing);
    // A saved single variant has to give way before the product can become colours and sizes.
    if (facts.variantRows && listing?.variantMode === 'single' && !input.stage) {
      for (const v of (await db.query.variants.findMany({ where: eq(variants.listingId, listing.id) })).filter((x) => x.pricePaise > 0)) {
        await deleteVariant({ auth: input.auth, id: v.id });
      }
    }
  }
  else if (action?.type === 'grid') facts = await factsFromGrid(action, listing);
  else if (u) {
    facts = await factsFromUnderstanding(u, guide, listing, labels, notes, input.signal);
    await learnHints(u, guide, listing);
    if (u.multipleProducts) {
      // Keep what the model extracted (it is told to describe only the first product); the
      // retailer sees the saved values in the reply and can correct anything that is off.
      notes.push('That sounds like more than one product. I saved the details for the first one here. Add the next product in a new product chat.');
    }
    if (u.intent === 'skip' && OPTIONAL_FIELDS.includes(input.currentField)) guide.skipped = [...new Set([...guide.skipped, input.currentField])];
    if (u.intent === 'done' && (input.currentField === 'colors' || input.currentField === 'sizes')) facts.confirm.push(input.currentField);
    if (u.intent === 'confirm' && input.currentField === 'copy') facts.confirm.push('copy');
    if (u.intent === 'confirm' && input.currentField === 'detected') facts.confirm.push('detected', 'copy', 'structure', 'colors');
  }

  // Photos can arrive after the retailer has already given prices or chosen "one colour". Colours the
  // photos show only become variants on a draft that has none yet; otherwise they are mentioned, not forced.
  const existingVariants = listingId
    ? (await db.query.variants.findMany({ where: eq(variants.listingId, listingId), columns: { id: true, pricePaise: true } }))
      .filter((v) => v.pricePaise > 0) : [];
  const chosenSingle = guide.confirmed.includes('structure') && listing?.variantMode === 'single';
  const colorsApply = !!plan?.makeVariants && existingVariants.length === 0 && !chosenSingle
    && listing?.variantMode !== 'custom';
  if (plan?.makeVariants && !colorsApply && listing?.variantMode !== 'color_size') {
    notes.push(`I can see ${plan.groups.length} colours in your photos, but this product is already set up as one. Tell me if you want them as separate colours.`);
  }

  if (plan && input.analysis && !action) {
    const filled = await factsFromAnalysis(input.analysis.analysis, facts, listing, guide, labels, notes, input.signal,
      colorsApply && listing?.variantMode !== 'color_size');
    guide.aiFilled = [...new Set([...guide.aiFilled, ...filled])];
    guide.analysis = {
      grouping: plan.makeVariants ? 'color_variants' : plan.kind === 'different_products' ? 'different_products' : 'same_product_angles',
      colors: plan.groups.map((g) => ({ name: g.name, hex: g.hex, photoCount: g.photos.length })),
      photoCount: plan.galleryOrder.length, leftoverCount: plan.leftover.length, leftoverUrls: plan.leftover,
    };
    if (plan.leftover.length) {
      notes.push(`${plan.leftover.length} photo${plan.leftover.length === 1 ? ' looks' : 's look'} like a different product, so I left ${plan.leftover.length === 1 ? 'it' : 'them'} out.`);
    }
  }

  // Facts that imply a decision the guide would otherwise ask about.
  const multi = !!facts.colorNames?.length || !!facts.sizeNames?.length || !!facts.variantRows?.length || facts.structure === 'multi';
  if (multi) facts.confirm.push('structure');
  if (facts.structure === 'single' || (facts.priceRupees !== undefined && !multi && listing?.variantMode !== 'color_size')) facts.confirm.push('structure');
  if (facts.variantRows?.length) {
    const rowColors = unique(facts.variantRows.map((r) => r.color ?? '').filter(Boolean));
    const rowSizes = unique(facts.variantRows.map((r) => r.size ?? '').filter(Boolean));
    if (rowColors.length) { facts.colorNames = unique([...(facts.colorNames ?? []), ...rowColors]); facts.confirm.push('colors'); }
    if (rowSizes.length) { facts.sizeNames = unique([...(facts.sizeNames ?? []), ...rowSizes]); facts.confirm.push('sizes'); }
    if (facts.variantRows.every((r) => r.stock !== undefined)) facts.confirm.push('stock');
  }
  if (facts.stock !== undefined) facts.confirm.push('stock');
  if (facts.listingPolicy) facts.confirm.push('policy');
  if (facts.categoryId) {
    const category = (await categoryCandidates()).find((c: Candidate) => c.id === facts.categoryId);
    if (!category) { notes.push('I could not find that category.'); delete facts.categoryId; }
    else {
      labels.set(category.id, category.label);
      if (!facts.gender && !listing?.gender && (category.gender === 'her' || category.gender === 'him')) facts.gender = category.gender;
    }
  }
  if (facts.brandId && !(await brandCandidates()).some((b) => b.id === facts.brandId)) {
    notes.push('I could not find that brand.'); delete facts.brandId;
  }
  if (facts.priceRupees !== undefined && !(facts.priceRupees > 0)) { notes.push('The price must be more than zero.'); delete facts.priceRupees; }
  if (facts.mrpRupees !== undefined && !(facts.mrpRupees > 0)) { notes.push('The MRP must be more than zero.'); delete facts.mrpRupees; }
  if (facts.stock !== undefined && !(Number.isInteger(facts.stock) && facts.stock >= 0)) {
    notes.push('Stock must be a whole number, zero or more.'); delete facts.stock;
    facts.confirm = facts.confirm.filter((c) => c !== 'stock');
  }
  if (input.stage) {
    // A live product: remember the change, write nothing until the retailer confirms.
    if (facts.generateMockups) {
      guard();
      const session = await db.query.productChatSessions.findFirst({ where: eq(productChatSessions.id, input.sessionId) });
      const job = await queueSessionMockup({
        auth: input.auth,
        session: { listingId, storeId: session?.storeId ?? '', mockupJobId },
        body: MockupBody.parse({ mode: facts.generateMockups.mode, ...(facts.generateMockups.modelGender && { modelGender: facts.generateMockups.modelGender }) }),
      });
      mockupJobId = job.id;
      notes.push('Your studio photo shoot has started. Open Studio photos to follow it.');
      delete facts.generateMockups;
    }
    const lines = describeFacts(facts, labels, input.imageUrls.length);
    if (lines.length) {
      const previous = guide.pending ?? { facts: {}, addPhotos: [], summary: [] };
      const known = new Map(previous.summary.map((line) => [line.split(':')[0]!, line] as [string, string]));
      for (const [, line] of lines) known.set(line.split(':')[0]!, line);
      guide.pending = {
        facts: mergeFacts(previous.facts, facts),
        addPhotos: [...new Set([...previous.addPhotos, ...input.imageUrls])].slice(0, 20),
        summary: [...known.values()],
      };
      notes.push(`Noted: ${lines.map(([, line]) => line).join('; ')}.`);
    } else if (!notes.length) {
      notes.push('I did not catch a change in that.');
    }
    guide.focus = null;
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }
  const photos = [...new Set(input.imageUrls)].slice(0, 20).filter((url) => !plan?.leftover.includes(url));
  // The best cover photo goes first, but only until the retailer has confirmed the draft.
  const reorder = !!plan && !guide.confirmed.includes('detected');
  const arrange = (existing: string[]) => {
    const base = [...new Set([...existing, ...photos])];
    if (!plan || !reorder) return base.slice(0, 20);
    return [...new Set([...plan.galleryOrder.filter((url) => base.includes(url)), ...base])].slice(0, 20);
  };

  // --- Create or patch the listing ---------------------------------------------------------
  const merged = (existing: string[] | undefined, added: string[] | undefined) => unique([...(existing ?? []), ...(added ?? [])]).slice(0, 10);
  const fields = {
    ...(facts.name !== undefined && { name: facts.name }),
    ...(facts.description !== undefined && { description: facts.description }),
    ...(facts.descriptionLong !== undefined && { descriptionLong: facts.descriptionLong }),
    ...(facts.categoryId !== undefined && { categoryId: facts.categoryId }),
    ...(facts.brandId !== undefined && { brandId: facts.brandId }),
    ...(facts.gender !== undefined && { gender: facts.gender }),
    ...(facts.listingPolicy !== undefined && { listingPolicy: facts.listingPolicy }),
    ...(facts.occasion && { occasion: merged(listing?.occasion, facts.occasion) }),
    ...(facts.ageGroups && { ageGroups: merged(listing?.ageGroups, facts.ageGroups) as never }),
    ...(facts.hsn !== undefined && { hsn: facts.hsn }),
  };
  const hasVariantFacts = facts.priceRupees !== undefined || facts.mrpRupees !== undefined || facts.sku !== undefined ||
    facts.stock !== undefined || facts.size !== undefined || multi;
  if (!listingId && !Object.keys(fields).length && !photos.length && !hasVariantFacts && !facts.draftCopy) {
    notes.push('I did not catch a product detail in that.');
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }

  guard();
  if (!listingId) {
    const created = await createListing({
      auth: input.auth,
      body: CreateListingBody.parse({ ...fields, ...(photos.length && { galleryUrls: arrange([]) }) }),
      inTx: async (tx, row) => {
        await tx.update(productChatSessions).set({ listingId: row.id, updatedAt: new Date() })
          .where(eq(productChatSessions.id, input.sessionId));
      },
    });
    listingId = created.data.id;
    listing = created.data;
    if (photos.length) saved.push(`${photos.length} photo${photos.length === 1 ? '' : 's'}`);
  } else {
    const patch: Record<string, unknown> = { ...fields };
    if (photos.length) patch['galleryUrls'] = arrange(listing?.galleryUrls ?? []);
    if (Object.keys(patch).length) {
      await patchListing({ auth: input.auth, id: listingId, body: PatchListingBody.parse(patch) });
      if (photos.length) saved.push(`${photos.length} photo${photos.length === 1 ? '' : 's'}`);
    }
  }
  if (facts.name) saved.push(`name ${facts.name}`);
  if (facts.categoryId) saved.push(`category ${labels.get(facts.categoryId) ?? ''}`.trim());
  if (facts.gender) saved.push(`for ${facts.gender === 'her' ? 'women' : facts.gender === 'him' ? 'men' : 'everyone'}`);
  if (facts.brandId) saved.push('brand');
  if (facts.listingPolicy) saved.push('return policy');
  if (facts.occasion) saved.push(`occasion ${facts.occasion.join(', ')}`);
  if (facts.ageGroups) saved.push(`age ${facts.ageGroups.join(', ')}`);

  // --- Everything below keeps the draft even if it fails -------------------------------------
  let succeeded = true;
  try {
    guard();
    listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? listing;
    if (!listing) throw AppError.notFound('Product draft not found');

    if (photos.length || facts.draftCopy) {
      const gallery = facts.draftCopy ? listing.galleryUrls : photos;
      const result = await draftCopy(listingId, listing, gallery, input.message, input.auth);
      if (result.drafted) saved.push('a draft name and description from your photo');
      else if (result.failed && photos.length) notes.push('Your photo is saved. I could not draft the name and description from it yet, so please type them.');
      if (result.drafted) listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? listing;
    }

    guard();
    if (plan && colorsApply && listing.variantMode !== 'color_size' && listing.variantMode !== 'custom') {
      // Colours the photos showed become variants, each carrying its own photos (best first).
      const savedVariants = (await db.query.variants.findMany({ where: eq(variants.listingId, listingId) }))
        .filter((v) => v.pricePaise > 0);
      if (!savedVariants.length) {
        const previous = (listing.draftVariantData ?? {}) as Record<string, unknown>;
        await patchListing({ auth: input.auth, id: listingId, body: PatchListingBody.parse({
          variantMode: 'color_size',
          draftVariantData: { ...previous, colors: plan.groups.map((g) => ({
            name: g.name, ...(g.hex && { colorHex: g.hex }),
            sizes: [{ size: '', sku: '', price: '', stock: '0', imageUrls: g.photos.slice(0, 20) }],
          })) },
        }) });
        saved.push(`${plan.groups.length} colours (${plan.groups.map((g) => g.name).join(', ')})`);
      }
    }
    if (plan?.makeVariants && listing.variantMode === 'color_size' && existingVariants.length === 0) {
      // The retailer named the colours first; give each the photos that show it.
      const previous = (listing.draftVariantData ?? {}) as { colors?: StagedColor[] };
      let matched = 0;
      const colors = (previous.colors ?? []).map((c) => {
        const group = plan.groups.find((g) => g.name.trim().toLowerCase() === c.name.trim().toLowerCase());
        if (!group) return c;
        matched += 1;
        return {
          ...c, ...(!c.colorHex && group.hex && { colorHex: group.hex }),
          sizes: c.sizes.map((s) => ({ ...s, imageUrls: s.imageUrls?.length ? s.imageUrls : group.photos.slice(0, 20) })),
        };
      });
      if (matched) {
        await patchListing({ auth: input.auth, id: listingId, body: PatchListingBody.parse({
          draftVariantData: { ...(listing.draftVariantData as Record<string, unknown>), colors },
        }) });
        saved.push(`photos matched to ${matched} colour${matched === 1 ? '' : 's'}`);
      }
    }
    if (facts.collapseColors && listing.variantMode === 'color_size') {
      const savedVariants = (await db.query.variants.findMany({ where: eq(variants.listingId, listingId) }))
        .filter((v) => v.pricePaise > 0);
      if (savedVariants.length) {
        notes.push('This product already has priced colours. Open the product editor to make it a single colour.');
      } else {
        const previous = { ...((listing.draftVariantData ?? {}) as Record<string, unknown>) };
        delete previous['colors'];
        await patchListing({ auth: input.auth, id: listingId, body: PatchListingBody.parse({
          variantMode: 'single', draftVariantData: Object.keys(previous).length ? previous : null,
        }) });
        guide.aiFilled = guide.aiFilled.filter((f) => f !== 'colors');
        if (guide.analysis) guide.analysis = { ...guide.analysis, grouping: 'same_product_angles' };
      }
      listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? listing;
    }
    listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? listing;
    const askedSizesOrColors = !!facts.colorNames?.length || !!facts.sizeNames?.length;
    if (facts.structure === 'multi' || (askedSizesOrColors && listing.variantMode !== 'color_size')) {
      await stageGrid(input.auth, listing, facts.colorNames ?? [], facts.sizeNames ?? []);
    } else if (askedSizesOrColors) {
      await stageGrid(input.auth, listing, facts.colorNames ?? [], facts.sizeNames ?? []);
    } else if (facts.structure === 'single' && listing.variantMode === 'color_size') {
      const groups = await db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listingId) });
      if (groups.some((g) => !g.isDefault)) {
        notes.push('This product already has colour groups. Open the product editor to make it a single product.');
      } else {
        await patchListing({ auth: input.auth, id: listingId, body: PatchListingBody.parse({ variantMode: 'single', draftVariantData: null }) });
      }
    }
    if (facts.colorNames?.length) saved.push(`colours ${facts.colorNames.join(', ')}`);
    if (facts.sizeNames?.length) saved.push(`sizes ${facts.sizeNames.join(', ')}`);

    guard();
    listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }) ?? listing;
    if (facts.variantRows?.length) {
      await applyGroupedRows(input.auth, listingId, facts.variantRows, facts.variantSet);
      saved.push('your colour and size details');
    } else if (hasVariantFacts && !multi || facts.priceRupees !== undefined || facts.mrpRupees !== undefined || facts.stock !== undefined) {
      if (listing.variantMode === 'color_size') {
        const applied = await applyUniform(input.auth, listing, facts);
        if (!applied) notes.push('Tell me the colours and sizes first, then I will set the price and stock for them.');
      } else if (listing.variantMode === 'single') {
        await applySingleVariant(input.auth, listingId, listing, facts);
      }
      if (facts.priceRupees !== undefined) saved.push(`price ${rupees(facts.priceRupees)}`);
      if (facts.mrpRupees !== undefined) saved.push(`MRP ${rupees(facts.mrpRupees)}`);
      if (facts.stock !== undefined) saved.push(`stock ${facts.stock}`);
    }

    if (facts.generateMockups) {
      guard();
      const session = await db.query.productChatSessions.findFirst({ where: eq(productChatSessions.id, input.sessionId) });
      const job = await queueSessionMockup({
        auth: input.auth,
        session: { listingId, storeId: session?.storeId ?? '', mockupJobId },
        body: MockupBody.parse({ mode: facts.generateMockups.mode, ...(facts.generateMockups.modelGender && { modelGender: facts.generateMockups.modelGender }) }),
      });
      mockupJobId = job.id;
      saved.push('your product photo shoot has started');
    }
  } catch (error) {
    if (input.signal.aborted) throw error;
    succeeded = false;
    const reason = error instanceof z.ZodError ? error.issues.map((i) => i.message).join('; ')
      : error instanceof AppError ? error.message : 'Please try again.';
    notes.push(`Your draft is saved, but I could not finish that: ${reason}`);
    // Things that did not apply must not be recorded as settled.
    facts.confirm = facts.confirm.filter((c) => c === 'copy' || c === 'policy');
  }

  // --- Settle guide state ----------------------------------------------------------------------
  const settled = facts.confirm.filter((c) => c !== 'focus');
  // A name/description the retailer wrote themselves needs no "does this look right?" step.
  if ((facts.name || facts.description) && listing?.name.trim() && listing.description?.trim()) settled.push('copy');
  guide.confirmed = [...new Set([...guide.confirmed, ...settled])];
  guide.focus = null;
  if (input.currentField !== 'review' && input.currentField === 'policy' && facts.listingPolicy === undefined && action?.type !== 'answer') {
    // no-op: policy stays open until the retailer chooses
  }
  return { listingId, mockupJobId, guide, saved: saved.filter(Boolean), notes, succeeded };
}
