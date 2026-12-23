/**
 * Loads everything the guide needs to decide the next question, from the database, in as few
 * round trips as possible. All reads; safe to call at the end of every turn and on a plain
 * GET of the session.
 */
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { db } from '@/db/client.js';
import {
  collections, productListings, retailerStores, sizeScales, variantGroups, variants,
} from '@/db/schema/index.js';
import type { productChatSessions } from '@/db/schema/product-chat.js';
import { isAllowed } from '@/shared/permissions.js';
import type { AccessTokenPayload } from '@/shared/auth/jwt.js';
import { getListingReadiness } from '../listings/listings.controller.js';
import type { Candidate } from './resolve.js';
import type { GuideInput, GuideListing } from './guide.js';
import { EMPTY_HINTS, type GuideState } from './types.js';

type Session = typeof productChatSessions.$inferSelect;
type Auth = AccessTokenPayload;

export function guideStateOf(session: Pick<Session, 'guideState'>): GuideState {
  const raw = session.guideState ?? {};
  return {
    skipped: raw.skipped ?? [],
    confirmed: raw.confirmed ?? [],
    focus: (raw.focus as GuideState['focus']) ?? null,
    language: raw.language ?? 'en',
    hints: {
      categoryIds: raw.hints?.categoryIds ?? EMPTY_HINTS.categoryIds,
      brandIds: raw.hints?.brandIds ?? EMPTY_HINTS.brandIds,
      colors: raw.hints?.colors ?? EMPTY_HINTS.colors,
      gender: raw.hints?.gender ?? null,
    },
    analysis: raw.analysis ? { ...raw.analysis, leftoverUrls: raw.analysis.leftoverUrls ?? [] } : null,
    aiFilled: raw.aiFilled ?? [],
    pending: raw.pending ? { facts: raw.pending.facts ?? {}, addPhotos: raw.pending.addPhotos ?? [], summary: raw.pending.summary ?? [] } : null,
  };
}

/** Active leaf categories as match candidates (both rail labels, parent for disambiguation). */
export async function categoryCandidates(): Promise<Candidate[]> {
  const rows = await db.query.categories.findMany({
    columns: { id: true, label: true, labelHim: true, gender: true, parentId: true, isActive: true },
  });
  const byId = new Map(rows.map((c) => [c.id, c]));
  const parents = new Set(rows.map((c) => c.parentId).filter((id): id is string => !!id));
  const out: Candidate[] = [];
  for (const c of rows) {
    if (!c.isActive || parents.has(c.id)) continue; // listings must sit on active leaves
    const parentLabel = c.parentId ? byId.get(c.parentId)?.label ?? null : null;
    out.push({ id: c.id, label: c.label, parentLabel, gender: c.gender });
    if (c.labelHim && c.labelHim !== c.label) out.push({ id: c.id, label: c.labelHim, parentLabel, gender: c.gender });
  }
  return out;
}

export async function brandCandidates(): Promise<Candidate[]> {
  const rows = await db.query.brands.findMany({ columns: { id: true, name: true, isActive: true } });
  return rows.filter((b) => b.isActive).map((b) => ({ id: b.id, label: b.name }));
}

/** Everything `computePrompt` needs, plus the readiness result for the review card. */
export async function loadGuideInput(
  auth: Auth,
  session: Session,
  opts: { mockupActive: boolean },
): Promise<{ input: GuideInput; readiness: ReadinessLike | null; rows: GuideRows }> {
  const state = guideStateOf(session);
  const [store, canMockups] = await Promise.all([
    db.query.retailerStores.findFirst({
      where: eq(retailerStores.id, session.storeId), columns: { delegationModeEnabled: true },
    }),
    isAllowed('retailer', auth.subRole ?? '', 'ai_catalog.generate'),
  ]);
  const listingRow = session.listingId
    ? await db.query.productListings.findFirst({ where: eq(productListings.id, session.listingId) })
    : null;
  const listing: GuideListing | null = listingRow ? {
    categoryId: listingRow.categoryId, gender: listingRow.gender, name: listingRow.name,
    description: listingRow.description, descriptionLong: listingRow.descriptionLong,
    galleryUrls: listingRow.galleryUrls, listingPolicy: listingRow.listingPolicy,
    brandId: listingRow.brandId, occasion: listingRow.occasion, ageGroups: listingRow.ageGroups,
    variantMode: listingRow.variantMode, draftVariantData: listingRow.draftVariantData ?? null,
  } : null;

  const [variantRows, groups, readiness] = listingRow
    ? await Promise.all([
      db.query.variants.findMany({ where: eq(variants.listingId, listingRow.id) }),
      db.query.variantGroups.findMany({ where: eq(variantGroups.listingId, listingRow.id) }),
      getListingReadiness({ auth, id: listingRow.id }).then((r) => r.data).catch(() => null),
    ])
    : [[], [], null];

  // Suggestion lookups: only what this prompt can actually show.
  const hintCategoryIds = state.hints.categoryIds.slice(0, 6);
  const [hintCategories, hintBrands, occasionRows, scaleRows] = await Promise.all([
    hintCategoryIds.length
      ? db.query.categories.findMany({ columns: { id: true, label: true } })
        .then((rows) => rows.filter((c) => hintCategoryIds.includes(c.id)))
      : Promise.resolve([]),
    state.hints.brandIds.length
      ? db.query.brands.findMany({ columns: { id: true, name: true } })
        .then((rows) => rows.filter((b) => state.hints.brandIds.includes(b.id)))
      : Promise.resolve([]),
    db.query.collections.findMany({
      where: and(eq(collections.kind, 'occasion'), isNotNull(collections.occasionTag)),
      columns: { occasionTag: true }, orderBy: [asc(collections.sortOrder)], limit: 12,
    }).catch(() => []),
    listingRow?.categoryId
      ? db.query.sizeScales.findMany({ where: eq(sizeScales.isActive, true), orderBy: [asc(sizeScales.sortOrder)] })
      : Promise.resolve([]),
  ]);

  const categorySlugs = listingRow?.categoryId ? await ancestorSlugs(listingRow.categoryId) : new Set<string>();
  const applicable = scaleRows.filter((s) =>
    s.categorySlugs.length > 0 && s.categorySlugs.some((slug) => categorySlugs.has(slug)));
  const scale = applicable[0] ?? scaleRows.find((s) => s.categorySlugs.length === 0);

  const input: GuideInput = {
    listing,
    variants: variantRows.map((v) => ({
      pricePaise: v.pricePaise, compareAtPrice: v.compareAtPrice,
      groupIsDefault: groups.find((g) => g.id === v.groupId)?.isDefault ?? true,
      size: v.attributes?.size ?? null,
    })),
    colorNames: groups.filter((g) => !g.isDefault).map((g) => g.name),
    state,
    caps: {
      canMockups, delegated: store?.delegationModeEnabled ?? false,
      mockupStarted: opts.mockupActive || !!session.mockupJobId,
    },
    readiness,
    lookups: {
      categoryLabels: new Map(hintCategories.map((c) => [c.id, c.label])),
      brandNames: new Map(hintBrands.map((b) => [b.id, b.name])),
      occasionTags: [...new Set(occasionRows.map((o) => o.occasionTag).filter((t): t is string => !!t))].slice(0, 8),
      sizeValues: scale?.values ?? [],
    },
  };
  return { input, readiness, rows: { listing: listingRow ?? null, variants: variantRows, groups } };
}

/** The raw rows `loadGuideInput` already read, handed on so the view needs no second round trip. */
export type GuideRows = {
  listing: typeof productListings.$inferSelect | null;
  variants: Array<typeof variants.$inferSelect>;
  groups: Array<typeof variantGroups.$inferSelect>;
};

type ReadinessLike = NonNullable<GuideInput['readiness']>;

async function ancestorSlugs(categoryId: string): Promise<Set<string>> {
  const rows = await db.query.categories.findMany({ columns: { id: true, slug: true, parentId: true } });
  const byId = new Map(rows.map((c) => [c.id, c]));
  const slugs = new Set<string>();
  const seen = new Set<string>();
  for (let cursor: string | null | undefined = categoryId; cursor && !seen.has(cursor);) {
    seen.add(cursor);
    const row = byId.get(cursor);
    if (!row) break;
    slugs.add(row.slug);
    cursor = row.parentId;
  }
  return slugs;
}
