/**
 * Photo analysis: one model call over everything the retailer uploaded for ONE product.
 *
 * It answers three things at once, so the retailer is asked about none of them:
 *  1. How the photos relate: the same item from several angles, the same item in different
 *     colours (→ colour variants), or different products altogether.
 *  2. Which photo is the best cover for each colour.
 *  3. What the garment is: name, description, category, audience, occasion, age group, and a
 *     brand only when a label is readable.
 *
 * `planFromAnalysis` is pure (no model, no database): it turns the model's answer into colour
 * groups and a gallery order, and is where the safety rules live (low confidence or unnamed
 * colours never create variants; photos of other products never enter this draft).
 */
import { z } from 'zod';
import { fetchReferenceImage } from '@/shared/gemini.js';
import { generateStructured, type AiPart } from '@/shared/ai-text.js';
import { AGE_RANGES } from '../listings/listings.validators.js';

export const MAX_ANALYSED_PHOTOS = 8;
/** Below this the model is guessing; the retailer's photos stay one colour. */
export const VARIANT_CONFIDENCE = 0.6;

const HEX = /^#[0-9a-fA-F]{6}$/;
const trimmed = z.string().trim();
const optionalText = (max: number) => trimmed.max(max).optional();

const ImageInfo = z.object({
  index: z.number().int().min(0),
  group: z.number().int().min(0).max(19).default(0),
  colorName: optionalText(40),
  colorHex: z.string().trim().optional().transform((v) => (v && HEX.test(v) ? v.toUpperCase() : undefined)),
  view: z.enum(['front', 'back', 'side', 'detail', 'flat', 'worn', 'other']).optional(),
  heroScore: z.number().min(0).max(10).optional(),
});

export const PhotoAnalysis = z.object({
  grouping: z.enum(['same_product_angles', 'color_variants', 'different_products']),
  confidence: z.number().min(0).max(1).optional(),
  images: z.array(ImageInfo).max(20).default([]),
  name: optionalText(200),
  description: optionalText(2000),
  descriptionLong: optionalText(6000),
  categoryText: optionalText(120),
  gender: z.enum(['her', 'him', 'unisex']).optional(),
  occasion: z.array(trimmed.min(1).max(40)).max(6).optional(),
  ageGroups: z.array(z.enum(AGE_RANGES)).max(AGE_RANGES.length).optional(),
  brandText: optionalText(80),
});
export type PhotoAnalysis = z.infer<typeof PhotoAnalysis>;

const str = { type: 'string' };
const JSON_SCHEMA = {
  type: 'object',
  properties: {
    grouping: { type: 'string', enum: ['same_product_angles', 'color_variants', 'different_products'] },
    confidence: { type: 'number' },
    images: {
      type: 'array', maxItems: 20,
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' }, group: { type: 'integer' }, colorName: str, colorHex: str,
          view: { type: 'string', enum: ['front', 'back', 'side', 'detail', 'flat', 'worn', 'other'] },
          heroScore: { type: 'number' },
        },
        required: ['index', 'group'],
      },
    },
    name: str, description: str, descriptionLong: str, categoryText: str,
    gender: { type: 'string', enum: ['her', 'him', 'unisex'] },
    occasion: { type: 'array', items: str, maxItems: 6 },
    ageGroups: { type: 'array', items: { type: 'string', enum: [...AGE_RANGES] } },
    brandText: str,
  },
  required: ['grouping', 'images'],
} as const;

const SYSTEM = [
  'You help an Indian clothing shop owner list ONE product. They uploaded several photos at once. Photos are numbered in the order given, starting at 0. Return JSON only.',
  'grouping: "same_product_angles" when every photo shows the same garment in the same colour (front, back, detail, flat-lay, worn); "color_variants" when the photos show the same garment design in DIFFERENT colours or prints; "different_products" when they show different garments. A different model, background or lighting for the same garment is NOT a different product.',
  'images: one entry per photo. group = a number identifying which colour (for color_variants) or which product (for different_products) the photo belongs to; use 0 for all photos when grouping is same_product_angles. colorName = the plain colour of the garment in that photo ("Mustard", "Navy Blue", "Red Floral"). colorHex = its closest #RRGGBB. view = what the shot shows.',
  'heroScore 0-10 = how good the photo is as the product\'s cover image: sharp, well lit, whole garment visible, plain background and a front view score high; blurry, dark, cropped, cluttered or detail-only shots score low.',
  'confidence 0-1 = how sure you are about grouping. If the photos could be one colour under different lighting, say same_product_angles.',
  'Then describe the garment in the FIRST group (the product of photo 0): name = a short catalogue title like "Mustard Cotton Straight Kurta" (colour, fabric if visible, style, type; no brand unless a logo is clearly readable). description = one plain sentence for a product card, under 160 characters. descriptionLong = 2 short HTML paragraphs using only <p>, <ul>, <li> and <strong>, describing the look, fit and use; never claim a fabric, size or care instruction you cannot see.',
  'categoryText = the shopkeeper\'s name for it in English ("women kurta", "men formal shirt"). Do not invent IDs. gender = her, him or unisex from the cut and styling. occasion = up to 4 occasions it suits (Casual, Festive, Wedding, Office, Party). ageGroups only if clearly for children or teens.',
  'brandText only if a brand logo or label is clearly readable in a photo; otherwise omit it. Omit every field you are not sure about. Never invent a price, size or brand.',
].join('\n');

function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== null).map(([k, v]) => [k, stripNulls(v)]),
    );
  }
  return value;
}

export type AnalysisResult = { analysis: PhotoAnalysis; urls: string[] };

/**
 * Look at up to `MAX_ANALYSED_PHOTOS` of the retailer's photos. `null` when no photo could be
 * read, so the caller falls back to the plain chat flow instead of failing the turn.
 */
export async function analyzePhotos(input: {
  urls: string[]; signal?: AbortSignal | undefined;
}): Promise<AnalysisResult | null> {
  const parts: AiPart[] = [];
  const used: string[] = [];
  for (const url of [...new Set(input.urls)].slice(0, MAX_ANALYSED_PHOTOS)) {
    try {
      const image = await fetchReferenceImage(url, input.signal);
      parts.push({ text: `Photo ${used.length}:` }, { image });
      used.push(url);
    } catch (error) {
      if (input.signal?.aborted) throw error;
      console.warn(`[product-chat] analysis skipped an unreadable photo: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!used.length) return null;
  parts.push({ text: `That is ${used.length} photo${used.length === 1 ? '' : 's'}. Analyse them.` });
  const analysis = await generateStructured({
    label: 'product_chat_analyze',
    system: SYSTEM,
    parts,
    jsonSchema: JSON_SCHEMA,
    validate: z.preprocess(stripNulls, PhotoAnalysis),
    signal: input.signal,
    maxOutputTokens: 3072,
  });
  return { analysis, urls: used };
}

// ---------------------------------------------------------------------------------------------

export type PlanGroup = { name: string; hex: string | null; photos: string[] };
export type PhotoPlan = {
  kind: PhotoAnalysis['grouping'];
  /** Colour groups, each with its photos best-first. One group for a single colour. */
  groups: PlanGroup[];
  /** True when the groups should become colour variants. */
  makeVariants: boolean;
  /** Every analysed photo that belongs in this draft, cover photo first. */
  galleryOrder: string[];
  /** Photos of OTHER products, kept out of this draft. */
  leftover: string[];
};

const VIEW_RANK: Record<string, number> = { front: 3, worn: 2, flat: 1 };
const score = (img: PhotoAnalysis['images'][number] | undefined) =>
  (img?.heroScore ?? 5) * 10 + (VIEW_RANK[img?.view ?? ''] ?? 0);

/** Turn the model's answer into colour groups and an order. Pure. */
export function planFromAnalysis(analysis: PhotoAnalysis, urls: string[]): PhotoPlan {
  const byIndex = new Map(analysis.images.map((i) => [i.index, i]));
  const sortBest = (indexes: number[]) =>
    [...indexes].sort((a, b) => score(byIndex.get(b)) - score(byIndex.get(a)) || a - b);

  // Which group each photo is in; a photo the model skipped joins group 0.
  const groupOf = (i: number) => byIndex.get(i)?.group ?? 0;
  const allIndexes = urls.map((_, i) => i);
  const groupIds = [...new Set(allIndexes.map(groupOf))].sort((a, b) => a - b);
  const members = (g: number) => allIndexes.filter((i) => groupOf(i) === g);

  const confident = (analysis.confidence ?? 1) >= VARIANT_CONFIDENCE;
  const named = (g: number) => byIndex.get(sortBest(members(g))[0]!)?.colorName?.trim();
  const hexOf = (g: number) => members(g).map((i) => byIndex.get(i)?.colorHex).find((h): h is string => !!h) ?? null;

  if (analysis.grouping === 'different_products' && confident && groupIds.length > 1) {
    // Keep the product that photo 0 shows; the rest belong in their own drafts.
    const keep = groupOf(0);
    const mine = sortBest(members(keep));
    return {
      kind: 'different_products',
      groups: [{ name: named(keep) ?? '', hex: hexOf(keep), photos: mine.map((i) => urls[i]!) }],
      makeVariants: false,
      galleryOrder: mine.map((i) => urls[i]!),
      leftover: allIndexes.filter((i) => groupOf(i) !== keep).map((i) => urls[i]!),
    };
  }

  const names = groupIds.map(named);
  const distinctNames = new Set(names.filter(Boolean).map((n) => n!.toLowerCase()));
  const variants = analysis.grouping === 'color_variants' && confident && groupIds.length > 1 &&
    names.every(Boolean) && distinctNames.size === groupIds.length;

  if (variants) {
    const groups = groupIds.map((g) => ({
      name: named(g)!, hex: hexOf(g), photos: sortBest(members(g)).map((i) => urls[i]!),
    }));
    return {
      kind: 'color_variants', groups, makeVariants: true,
      galleryOrder: groups.flatMap((g) => g.photos), leftover: [],
    };
  }

  // One colour: every photo, best cover first.
  const ordered = sortBest(allIndexes).map((i) => urls[i]!);
  const colorName = named(groupIds[0] ?? 0) ?? '';
  return {
    kind: 'same_product_angles',
    groups: [{ name: colorName, hex: hexOf(groupIds[0] ?? 0), photos: ordered }],
    makeVariants: false, galleryOrder: ordered, leftover: [],
  };
}
