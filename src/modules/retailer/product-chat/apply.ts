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
  createGroup, createGroupVariant, createListing, patchListing, patchVariant, upsertDefaultVariant,
} from '../listings/listings.controller.js';
import {
  AGE_RANGES, CreateGroupBody, CreateGroupVariantBody, CreateListingBody, DefaultVariantBody,
  PatchListingBody, PatchVariantBody,
} from '../listings/listings.validators.js';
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
  signal: AbortSignal;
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
  const combos: Combo[] = saved.map((v) => ({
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
  const savedVariants = await db.query.variants.findMany({ where: eq(variants.listingId, listing.id) });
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
        size: sizeName, sku: '', price: placeholder?.price ?? '', stock: placeholder?.stock ?? '0', imageUrls: [],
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
async function applyGroupedRows(auth: Auth, listingId: string, rows: Row[]) {
  const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
  if (!listing) throw AppError.notFound('Product draft not found');
  if (listing.variantMode === 'custom') {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product uses custom options. Open the product editor to finish its variants.');
  }
  const savedVariants = await db.query.variants.findMany({ where: eq(variants.listingId, listingId) });
  if (listing.variantMode === 'single' && savedVariants.length) {
    throw new AppError(409, ErrorCode.InvalidState,
      'This product already has a single variant. Open the product editor to change its variant structure.');
  }
  const previous = (listing.draftVariantData ?? {}) as { colors?: StagedColor[]; [key: string]: unknown };
  const colors: StagedColor[] = (previous.colors ?? []).map((color) => ({
    name: color.name, ...(color.colorHex && { colorHex: color.colorHex }),
    sizes: color.sizes.map((size) => ({ ...size })),
  }));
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
  const remaining = { ...previous };
  if (incomplete.length) remaining.colors = incomplete; else delete remaining.colors;
  await patchListing({ auth, id: listingId, body: PatchListingBody.parse({
    draftVariantData: Object.keys(remaining).length ? remaining : null,
  }) });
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
    return { listingId, mockupJobId, guide, saved, notes, succeeded: true };
  }

  // --- Collect facts ---------------------------------------------------------------------
  let facts: Facts = { confirm: [] };
  if (action?.type === 'answer') facts = factsFromAction(action, guide, notes);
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
  const photos = [...new Set(input.imageUrls)].slice(0, 20);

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
      body: CreateListingBody.parse({ ...fields, ...(photos.length && { galleryUrls: photos }) }),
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
    if (photos.length) patch['galleryUrls'] = [...new Set([...(listing?.galleryUrls ?? []), ...photos])].slice(0, 20);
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
      await applyGroupedRows(input.auth, listingId, facts.variantRows);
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
