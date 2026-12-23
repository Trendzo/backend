/**
 * The retailer-facing summary of the draft, built from the real rows on every view: the
 * sticky "draft" card (cover photo, price, colours, what is still missing), the "here is what I
 * found" card, and the sizes / price / stock grid. Nothing here is stored; it cannot go stale.
 */
import { eq } from 'drizzle-orm';
import { db } from '@/db/client.js';
import { brands, categories } from '@/db/schema/index.js';
import type { GuideRows } from './context.js';
import { knownSizes, openRequired, type GuideInput } from './guide.js';
import type {
  ChatAction, DetectedColor, DetectedRow, DetectedSpec, EditableField, GridSpec, GuideField,
} from './types.js';

type StagedSize = { size: string; price: string; mrp?: string; stock: string; imageUrls: string[] };
type StagedColor = { name: string; colorHex?: string; sizes: StagedSize[] };
type Staged = { colors?: StagedColor[]; basePrice?: string; baseMrp?: string; single?: { stock?: string; size?: string } };

export type DraftColor = DetectedColor;
export type MissingItem = { id: string; label: string; optional: boolean; action: ChatAction | null };

export type DraftView = {
  heroUrl: string | null;
  photoCount: number;
  name: string;
  categoryLabel: string | null;
  gender: 'her' | 'him' | 'unisex' | null;
  pricePaise: { min: number; max: number } | null;
  mrpPaise: number | null;
  colors: DraftColor[];
  sizes: string[];
  stockTotal: number;
  aiFilled: string[];
  progress: { done: number; total: number };
  missing: MissingItem[];
};

const GENDER_LABEL = { her: 'Her', him: 'Him', unisex: 'Everyone' } as const;
const staged = (rows: GuideRows): Staged => (rows.listing?.draftVariantData ?? {}) as Staged;
const num = (v: string | undefined) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

export async function categoryLabelOf(id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  const row = await db.query.categories.findFirst({ where: eq(categories.id, id), columns: { label: true, parentId: true } });
  if (!row) return null;
  const parent = row.parentId
    ? await db.query.categories.findFirst({ where: eq(categories.id, row.parentId), columns: { label: true } }) : null;
  return parent ? `${parent.label} · ${row.label}` : row.label;
}

async function brandNameOf(id: string | null | undefined): Promise<string | null> {
  if (!id) return null;
  return (await db.query.brands.findFirst({ where: eq(brands.id, id), columns: { name: true } }))?.name ?? null;
}

/** Saved colour groups first, then colours still staged (no price yet), each with its cover photo. */
export function draftColors(rows: GuideRows): DraftColor[] {
  const out: DraftColor[] = [];
  for (const g of rows.groups.filter((x) => !x.isDefault)) {
    const photos = [...new Set(rows.variants.filter((v) => v.groupId === g.id).flatMap((v) => v.imageUrls))];
    out.push({ name: g.name, hex: g.colorHex ?? null, heroUrl: photos[0] ?? null, photoCount: photos.length });
  }
  for (const c of staged(rows).colors ?? []) {
    if (!c.name.trim() || out.some((o) => o.name.toLowerCase() === c.name.toLowerCase())) continue;
    const photos = [...new Set(c.sizes.flatMap((s) => s.imageUrls))];
    out.push({ name: c.name, hex: c.colorHex ?? null, heroUrl: photos[0] ?? null, photoCount: photos.length });
  }
  return out;
}

function priceRange(rows: GuideRows): { min: number; max: number } | null {
  const prices = rows.variants.map((v) => v.pricePaise).filter((p) => p > 0);
  for (const c of staged(rows).colors ?? []) for (const s of c.sizes) {
    const p = num(s.price);
    if (p && p > 0) prices.push(Math.round(p * 100));
  }
  const base = num(staged(rows).basePrice);
  if (base && base > 0) prices.push(Math.round(base * 100));
  return prices.length ? { min: Math.min(...prices), max: Math.max(...prices) } : null;
}

function mrpPaise(rows: GuideRows): number | null {
  const mrps = rows.variants.map((v) => v.compareAtPrice).filter((p): p is number => !!p && p > 0);
  for (const c of staged(rows).colors ?? []) for (const s of c.sizes) {
    const p = num(s.mrp);
    if (p && p > 0) mrps.push(Math.round(p * 100));
  }
  const base = num(staged(rows).baseMrp);
  if (base && base > 0) mrps.push(Math.round(base * 100));
  return mrps.length ? Math.max(...mrps) : null;
}

function stockTotal(rows: GuideRows): number {
  let total = rows.variants.reduce((sum, v) => sum + (v.stock ?? 0), 0);
  for (const c of staged(rows).colors ?? []) for (const s of c.sizes) total += num(s.stock) ?? 0;
  return total;
}

const MISSING: Partial<Record<GuideField, { label: string; edit: EditableField | null }>> = {
  detected: { label: 'Confirm what I found', edit: null },
  category: { label: 'Category', edit: 'category' },
  gender: { label: 'Who it is for', edit: 'gender' },
  name: { label: 'Name', edit: 'name' },
  description: { label: 'Description', edit: 'description' },
  copy: { label: 'Check name and description', edit: 'name' },
  structure: { label: 'Colours and sizes', edit: 'structure' },
  colors: { label: 'Colours', edit: 'colors' },
  variantGrid: { label: 'Sizes, price and stock', edit: 'price' },
  policy: { label: 'Return policy', edit: 'policy' },
};

/** What is still needed to go live, each item a tap that asks the question right here in the chat. */
export function missingItems(input: GuideInput): MissingItem[] {
  const items: MissingItem[] = [];
  for (const field of openRequired(input)) {
    if (field === 'photos') { items.push({ id: 'photos', label: 'Add photos', optional: false, action: null }); continue; }
    const meta = MISSING[field];
    if (meta) items.push({ id: field, label: meta.label, optional: false, action: meta.edit ? { type: 'edit', field: meta.edit } : null });
  }
  const l = input.listing;
  // Colours and sizes can always be revisited once they have been set up.
  if (l && l.galleryUrls.length > 0 && !openRequired(input).includes('variantGrid')) {
    items.push({ id: 'variants', label: 'Colours & sizes', optional: true, action: { type: 'edit', field: 'colors' } });
  }
  if (l && l.galleryUrls.length > 0) {
    if (!l.brandId) items.push({ id: 'brand', label: 'Brand', optional: true, action: { type: 'edit', field: 'brand' } });
    if (!l.occasion.length) items.push({ id: 'occasion', label: 'Occasion', optional: true, action: { type: 'edit', field: 'occasion' } });
  }
  return items;
}

export async function buildDraft(
  input: GuideInput, rows: GuideRows, progress: { done: number; total: number },
): Promise<DraftView | null> {
  const l = rows.listing;
  if (!l) return null;
  return {
    heroUrl: l.galleryUrls[0] ?? null,
    photoCount: l.galleryUrls.length,
    name: l.name,
    categoryLabel: await categoryLabelOf(l.categoryId),
    gender: (l.gender as DraftView['gender']) ?? null,
    pricePaise: priceRange(rows),
    mrpPaise: mrpPaise(rows),
    colors: draftColors(rows),
    sizes: knownSizes(input),
    stockTotal: stockTotal(rows),
    aiFilled: input.state.aiFilled,
    progress,
    missing: missingItems(input),
  };
}

/** The "here is what I found" card. */
export async function buildDetected(input: GuideInput, rows: GuideRows): Promise<DetectedSpec | null> {
  const l = rows.listing;
  if (!l) return null;
  const ai = (key: string) => input.state.aiFilled.includes(key);
  const list: DetectedRow[] = [];
  const add = (key: string, label: string, value: string | null | undefined, editField: EditableField | null) => {
    if (value?.trim()) list.push({ key, label, value: value.trim(), ai: ai(key), editField });
  };
  add('name', 'Name', l.name, 'name');
  add('category', 'Category', await categoryLabelOf(l.categoryId), 'category');
  add('gender', 'For', l.gender ? GENDER_LABEL[l.gender as keyof typeof GENDER_LABEL] : null, 'gender');
  add('occasion', 'Occasion', l.occasion.join(', '), 'occasion');
  add('ageGroups', 'Age group', l.ageGroups.join(', '), 'ageGroups');
  add('brand', 'Brand', await brandNameOf(l.brandId), 'brand');
  return {
    rows: list, colors: draftColors(rows), photoCount: l.galleryUrls.length,
    leftoverCount: input.state.analysis?.leftoverCount ?? 0,
    leftoverUrls: input.state.analysis?.leftoverUrls ?? [],
  };
}

/** The sizes / price / stock grid with whatever is already saved filled in. */
export function buildGrid(input: GuideInput, rows: GuideRows): GridSpec | null {
  if (!rows.listing) return null;
  const colors = draftColors(rows);
  const stock: GridSpec['stock'] = {};
  const put = (color: string, size: string, qty: number) => { (stock[color] ??= {})[size] = qty; };
  for (const v of rows.variants) {
    if (!(v.pricePaise > 0)) continue; // unpriced placeholder, not a size the retailer gave
    const group = rows.groups.find((g) => g.id === v.groupId);
    put(group && !group.isDefault ? group.name : '', v.attributes?.size ?? '', v.stock ?? 0);
  }
  for (const c of staged(rows).colors ?? []) for (const s of c.sizes) {
    if (num(s.price)) put(c.name, s.size, num(s.stock) ?? 0);
  }
  const range = priceRange(rows);
  const mrp = mrpPaise(rows);
  const cells: GridSpec['cells'] = [];
  const photosOf = (name: string): string[] => {
    const urls: string[] = [];
    for (const g of rows.groups.filter((x) => !x.isDefault && x.name.toLowerCase() === name.toLowerCase())) {
      for (const v of rows.variants.filter((x) => x.groupId === g.id)) urls.push(...v.imageUrls);
    }
    for (const c of staged(rows).colors ?? []) {
      if (c.name.toLowerCase() === name.toLowerCase()) for (const s of c.sizes) urls.push(...s.imageUrls);
    }
    return [...new Set(urls)];
  };
  for (const v of rows.variants) {
    if (!(v.pricePaise > 0)) continue;
    const group = rows.groups.find((g) => g.id === v.groupId);
    cells.push({
      color: group && !group.isDefault ? group.name : '', size: v.attributes?.size ?? '',
      priceRupees: v.pricePaise / 100, mrpRupees: v.compareAtPrice ? v.compareAtPrice / 100 : null, stock: v.stock ?? 0,
    });
  }
  for (const c of staged(rows).colors ?? []) for (const s of c.sizes) {
    const p = num(s.price);
    if (p && p > 0) cells.push({ color: c.name, size: s.size, priceRupees: p, mrpRupees: num(s.mrp), stock: num(s.stock) ?? 0 });
  }
  return {
    colors: colors.map((c) => ({ name: c.name, hex: c.hex, photos: photosOf(c.name) })),
    galleryUrls: rows.listing.galleryUrls,
    cells,
    sizeOptions: input.lookups.sizeValues,
    selectedSizes: knownSizes(input),
    priceRupees: range ? range.min / 100 : null,
    mrpRupees: mrp ? mrp / 100 : null,
    stock,
  };
}
