import { z } from 'zod';
import { UQC_CODES } from '@/shared/gst-portal/uqc.js';
import { PositivePaiseSchema, StockSchema } from '@/shared/validation/common.js';

/**
 * Per-item price ceiling. The hard limit is the int4 column (₹2,14,74,836.47), but
 * that is a storage artifact, not a business rule — and a retailer types RUPEES, so
 * the message has to speak rupees. ₹1 crore sits well above any real listing and
 * well below the column's ceiling, which leaves the overflow unreachable by design.
 */
export const MAX_PRICE_RUPEES = 1_00_00_000;
const MAX_PRICE_PAISE = MAX_PRICE_RUPEES * 100;
const priceCeilingMsg = `Price must be ₹${MAX_PRICE_RUPEES.toLocaleString('en-IN')} or less`;

/**
 * Strictly positive price in paise: a variant's selling price, and MRP. A variant always
 * has a real price (the DB enforces price_paise > 0); a draft that has no price yet simply
 * has no variant yet — the listing is saved on its own and the variant is created once the
 * retailer prices it.
 */
const ListingPricePaiseSchema = PositivePaiseSchema.max(MAX_PRICE_PAISE, priceCeilingMsg);
const priceRequiredMsg = 'Enter a selling price greater than 0 to save this variant';
const SellingPriceSchema = z
  .number({ required_error: priceRequiredMsg, invalid_type_error: priceRequiredMsg })
  .int(priceRequiredMsg)
  .positive(priceRequiredMsg)
  .max(MAX_PRICE_PAISE, priceCeilingMsg);

export const GenderEnum = z.enum(['her', 'him', 'unisex']);

export const IdParam = z.object({ id: z.string() });
export const ListingIdParam = z.object({ listingId: z.string() });
export const GroupParam = z.object({ listingId: z.string(), groupId: z.string() });

export const VariantModeEnum = z.enum(['single', 'color_size', 'custom']);
const WebVariantDraft = z.object({
  id: z.string().optional(),
  attributes: z.record(z.string(), z.string()),
  attributesLabel: z.string().max(120),
  sku: z.string().max(64),
  pricePaise: z.number().int().nullable(),
  compareAtPrice: z.number().int().nullable(),
  stock: z.number().int().nullable(),
  imageUrls: z.array(z.string().url()).max(20),
  isActive: z.boolean(),
});
const DraftVariantData = z.object({
  basePrice: z.string().max(40).optional(),
  baseMrp: z.string().max(40).optional(),
  single: z.object({
    sku: z.string().max(64).optional(), size: z.string().max(40).optional(),
    stock: z.string().max(20).optional(), imageUrls: z.array(z.string().url()).max(20).optional(),
  }).optional(),
  colors: z.array(z.object({
    name: z.string().max(60), colorHex: z.string().max(7).optional(),
    sizes: z.array(z.object({ size: z.string().max(40), sku: z.string().max(64),
      price: z.string().max(40), mrp: z.string().max(40).optional(), stock: z.string().max(20),
      serverVariantId: z.string().optional(),
      imageUrls: z.array(z.string().url()).max(20),
    })).max(100),
  })).max(50).optional(),
  web: z.object({
    mode: VariantModeEnum,
    variants: z.array(WebVariantDraft).max(100),
    groups: z.array(z.object({
      id: z.string().optional(), name: z.string().max(60),
      colorHex: z.string().max(20).nullable(), sortOrder: z.number().int(),
      isNoColor: z.boolean().optional(),
      sizes: z.array(WebVariantDraft.extend({ size: z.string().max(40) })).max(100),
    })).max(50),
  }).optional(),
}).strict();

/** System age ranges a product can target (multi-select; [] = unspecified). */
export const AGE_RANGES = ['0-2', '3-7', '8-12', '13-17', '18-24', '25-40', '40+'] as const;
export const AgeRangeEnum = z.enum(AGE_RANGES);

export const ListQuery = z.object({
  status: z.enum(['draft', 'active', 'retired', 'taken_down']).optional(),
  sort: z.enum(['updated_desc', 'name_asc']).optional(),
});

/** Filters for the full product + variant CSV export. */
export const ListingsExportQuery = z.object({
  status: z.enum(['draft', 'active', 'retired', 'taken_down']).optional(),
  categoryId: z.string().optional(),
});

export const CreateListingBody = z.object({
  name: z.string().trim().max(200).default(''),
  description: z.string().trim().max(2_000).optional(),
  // Rich HTML — sanitized server-side in the controller before persisting.
  // Raw cap is slightly above the post-sanitize byte cap (LONG_DESC_MAX_BYTES).
  descriptionLong: z.string().max(110_000).optional(),
  // Optional so a draft can be saved before a brand is picked (brand_id is
  // nullable in the DB). Publishing still requires a complete listing.
  brandId: z.string().min(1).optional(),
  categoryId: z.string().min(1).optional(),
  gender: GenderEnum.optional(),
  listingPolicy: z.enum(['return', 'replace', 'final_sale']).default('return'),
  galleryUrls: z.array(z.string().url()).max(20).default([]),
  occasion: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  ageGroups: z.array(AgeRangeEnum).max(AGE_RANGES.length).default([]),
  hsn: z.string().trim().max(8).optional(),
  templateId: z.string().optional(),
  // Defaults in the controller: 'custom' when templateId is set, else 'single'.
  variantMode: VariantModeEnum.optional(),
  // null = nothing staged (builds before 1.9.2 send it on create); same meaning as omitted.
  draftVariantData: DraftVariantData.nullable().optional(),
});

export const PatchListingBody = z
  .object({
    name: z.string().trim().max(200).optional(),
    description: z.string().trim().max(2_000).optional(),
    // null clears the long description; sanitized in the controller.
    descriptionLong: z.string().max(110_000).nullable().optional(),
    brandId: z.string().min(1).nullable().optional(),
    categoryId: z.string().min(1).nullable().optional(),
    gender: GenderEnum.nullable().optional(),
    draftVariantData: DraftVariantData.nullable().optional(),
    listingPolicy: z.enum(['return', 'replace', 'final_sale']).optional(),
    galleryUrls: z.array(z.string().url()).max(20).optional(),
    occasion: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    ageGroups: z.array(AgeRangeEnum).max(AGE_RANGES.length).optional(),
    hsn: z.string().trim().max(8).optional(),
    // Unit for the GST return's HSN summary; unset follows the HSN chapter.
    uqc: z.enum(UQC_CODES).optional(),
    templateId: z.string().nullable().optional(),
    variantMode: VariantModeEnum.optional(),
    status: z.enum(['draft', 'active', 'retired']).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

// ===== Variant groups (system color → size hierarchy) =====

const ColorHexSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Color must be a #RRGGBB hex value');

export const CreateGroupBody = z.object({
  name: z.string().trim().min(1).max(60),
  colorHex: ColorHexSchema.optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export const PatchGroupBody = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    // null clears the swatch.
    colorHex: ColorHexSchema.nullable().optional(),
    sortOrder: z.number().int().min(0).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

/** Group-scoped variant create: identity (attributes/label) is server-derived.
 *  `size` is OPTIONAL — omitting it makes a colour-only variant ("Black"), the
 *  single-axis case. Omitting it inside the default (colour-less) group is rejected,
 *  since that would leave the variant with no axes at all. */
const GroupVariantInput = z
  .object({
    size: z.string().trim().min(1).max(40).optional(),
    sku: z.string().trim().min(1).max(64).optional(),
    pricePaise: SellingPriceSchema,
    compareAtPrice: ListingPricePaiseSchema.optional(),
    stock: StockSchema.default(0),
    imageUrls: z.array(z.string().url()).default([]),
  })
  .refine(
    (v) => v.compareAtPrice === undefined || v.compareAtPrice > v.pricePaise,
    { message: 'Compare-at price must be greater than the selling price' },
  );

export const CreateGroupVariantBody = GroupVariantInput;

export const BulkCreateGroupVariantsBody = z.object({
  variants: z.array(GroupVariantInput).min(1).max(100),
});

/** Idempotent upsert of the single-product default variant. */
export const DefaultVariantBody = z
  .object({
    sku: z.string().trim().min(1).max(64).optional(),
    pricePaise: SellingPriceSchema,
    compareAtPrice: ListingPricePaiseSchema.nullable().optional(),
    stock: StockSchema.default(0),
    imageUrls: z.array(z.string().url()).default([]),
  })
  .refine(
    (v) => v.compareAtPrice == null || v.compareAtPrice > v.pricePaise,
    { message: 'Compare-at price must be greater than the selling price' },
  );

// compareAtPrice is the struck-through "was" price; when present it must exceed
// the selling price.
const comparePriceRefine = (v: { pricePaise: number; compareAtPrice?: number | undefined }) =>
  v.compareAtPrice === undefined || v.compareAtPrice > v.pricePaise;
const comparePriceMsg = { message: 'Compare-at price must be greater than the selling price' };

export const CreateVariantBody = z
  .object({
    attributes: z.record(z.string(), z.string()),
    attributesLabel: z.string().trim().min(1).max(120),
    // Optional explicit parent group; defaults to the listing's default group.
    groupId: z.string().optional(),
    sku: z.string().trim().min(1).max(64).optional(),
    pricePaise: ListingPricePaiseSchema,
    compareAtPrice: ListingPricePaiseSchema.optional(),
    stock: StockSchema.default(0),
    imageUrls: z.array(z.string().url()).default([]),
  })
  .refine(comparePriceRefine, comparePriceMsg);

export const BulkCreateVariantsBody = z.object({
  variants: z
    .array(
      z
        .object({
          attributes: z.record(z.string(), z.string()),
          attributesLabel: z.string().trim().min(1).max(120),
          sku: z.string().trim().min(1).max(64).optional(),
          pricePaise: ListingPricePaiseSchema,
          compareAtPrice: ListingPricePaiseSchema.optional(),
          stock: StockSchema.default(0),
          imageUrls: z.array(z.string().url()).default([]),
        })
        .refine(comparePriceRefine, comparePriceMsg),
    )
    .min(1)
    .max(100),
});

export const PatchVariantBody = z
  .object({
    // Raw identity edits are only honoured on `custom`-mode listings; the
    // system path derives identity from group + size (controller-enforced).
    attributes: z.record(z.string(), z.string()).optional(),
    attributesLabel: z.string().trim().min(1).max(120).optional(),
    // System path: change this variant's size (identity re-derived).
    size: z.string().trim().min(1).max(40).optional(),
    // Move the variant to another group on the same listing (identity re-derived).
    groupId: z.string().optional(),
    sku: z.string().trim().min(1).max(64).nullable().optional(),
    pricePaise: ListingPricePaiseSchema.optional(),
    // null clears the compare-at price; cross-field check vs pricePaise is done
    // in the controller (Zod can't see the existing row's price).
    compareAtPrice: ListingPricePaiseSchema.nullable().optional(),
    stock: StockSchema.optional(),
    isActive: z.boolean().optional(),
    imageUrls: z.array(z.string().url()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'No fields to update' });

/** Query for the live SKU-availability check in the wizard's Step 1. */
export const SkuAvailableQuery = z.object({
  sku: z.string().trim().min(1).max(64),
  excludeVariantId: z.string().optional(),
});

/** Params for publishing a single variant. */
export const VariantPubParam = z.object({
  listingId: z.string(),
  vid: z.string(),
});

export const BulkStatusBody = z.object({
  ids: z.array(z.string()).min(1).max(100),
  status: z.enum(['active', 'draft', 'retired']),
});
