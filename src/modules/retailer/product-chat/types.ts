import { z } from 'zod';
import { AGE_RANGES } from '../listings/listings.validators.js';

/** Languages the assistant replies in. Product data saved to the listing stays English. */
export const REPLY_LANGUAGES = ['en', 'hi', 'hinglish'] as const;
export type ReplyLanguage = (typeof REPLY_LANGUAGES)[number];

/** Every step the guided conversation can be on, in conversation order. */
export const GUIDE_FIELDS = [
  'photos', 'detected', 'category', 'gender', 'name', 'description', 'copy', 'structure',
  'colors', 'sizes', 'variantGrid', 'price', 'stock', 'policy',
  'brand', 'mrp', 'occasion', 'ageGroups', 'mockups', 'review', 'live',
] as const;
export type GuideField = (typeof GUIDE_FIELDS)[number];

/** Fields the retailer can ask to change from the review card or by chip. */
export const EDITABLE_FIELDS = [
  'category', 'gender', 'name', 'description', 'structure', 'colors', 'sizes', 'price', 'stock',
  'policy', 'brand', 'mrp', 'occasion', 'ageGroups',
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];

const AnswerValue = z.union([z.string().trim().min(1).max(200), z.number().finite()]);

/**
 * A tap on a suggestion chip. Actions bypass the language model entirely: the server checks
 * them against the current step and applies them directly, so a tap is instant, free and
 * can never be misread.
 */
export const ChatAction = z.discriminatedUnion('type', [
  z.object({ type: z.literal('answer'), field: z.enum(GUIDE_FIELDS), value: AnswerValue }),
  z.object({ type: z.literal('skip'), field: z.enum(GUIDE_FIELDS) }),
  z.object({ type: z.literal('skip_all') }),
  z.object({ type: z.literal('edit'), field: z.enum(EDITABLE_FIELDS) }),
  /** The combined sizes / price / stock step: one tap saves the whole grid. */
  z.object({
    type: z.literal('grid'),
    sizes: z.array(z.string().trim().min(1).max(20)).max(12),
    priceRupees: z.number().positive().max(10_000_000),
    mrpRupees: z.number().positive().max(10_000_000).optional(),
    /** One number for every colour × size, or `{ colour: { size: pieces } }`. */
    stock: z.union([
      z.number().int().min(0).max(1_000_000),
      z.record(z.string().max(60), z.record(z.string().max(20), z.number().int().min(0).max(1_000_000))),
    ]),
  }),
  /**
   * The variant builder: the complete colour × size set with its own price and stock per cell.
   * What is missing from `rows` is removed from the product, so one tap can add or drop colours
   * and sizes. No colours and one size (or none) is a single product.
   */
  z.object({
    type: z.literal('variants'),
    colors: z.array(z.object({
      name: z.string().trim().min(1).max(60),
      hex: z.string().trim().max(9).optional(),
      /** Photos of this colour; omitted = leave as is. */
      imageUrls: z.array(z.string().url()).max(20).optional(),
    })).max(20),
    rows: z.array(z.object({
      color: z.string().trim().max(60),
      size: z.string().trim().max(20),
      priceRupees: z.number().positive().max(10_000_000),
      mrpRupees: z.number().positive().max(10_000_000).optional(),
      stock: z.number().int().min(0).max(1_000_000),
    })).min(1).max(200),
  }),
]);
export type ChatAction = z.infer<typeof ChatAction>;

export type PromptChip = {
  id: string;
  label: string;
  /** Sent back as `action` when the chip is tapped. */
  action: ChatAction;
};

export type PromptKind =
  | 'photos'   // needs product photos (camera / gallery)
  | 'detected' // what the photos revealed: one card to confirm or edit
  | 'variantGrid' // sizes + price + stock for every colour, in one step
  | 'choice'   // pick one chip
  | 'text'     // free text or voice
  | 'number'   // a number, free text or voice
  | 'list'     // a short list (colours, sizes): chips add to it, free text sets it
  | 'confirm'  // yes / change
  | 'review'   // everything done, ready to publish
  | 'live';    // the product is published: ask for changes, they are staged until confirmed  // everything done, ready to publish

/** One row of the "here is what I found" card. */
export type DetectedRow = { key: string; label: string; value: string; ai: boolean; editField: EditableField | null };
export type DetectedColor = { name: string; hex: string | null; heroUrl: string | null; photoCount: number };
export type DetectedSpec = {
  rows: DetectedRow[]; colors: DetectedColor[]; photoCount: number; leftoverCount: number; leftoverUrls: string[];
};
export type GridSpec = {
  colors: Array<{ name: string; hex: string | null; photos: string[] }>;
  /** Every photo on the draft, so a colour can be given its own. */
  galleryUrls: string[];
  /** Saved or staged colour × size values ('' = no colour / no size). */
  cells: Array<{ color: string; size: string; priceRupees: number; mrpRupees: number | null; stock: number }>;
  /** Sizes the retailer can tap, for this category. */
  sizeOptions: string[];
  selectedSizes: string[];
  priceRupees: number | null;
  mrpRupees: number | null;
  /** Current stock per colour ('' = no colour) per size; empty when nothing is saved yet. */
  stock: Record<string, Record<string, number>>;
};

export type ProductChatPrompt = {
  field: GuideField;
  kind: PromptKind;
  chips: PromptChip[];
  /** Chip that opens the app's searchable picker over the full catalogue list. */
  browse: 'category' | 'brand' | null;
  allowSkip: boolean;
  /** True when a "skip all and review" shortcut makes sense (optional fields remain). */
  canSkipAll: boolean;
  progress: { done: number; total: number };
  /** Short plain-text hint under the question ("e.g. 899"). */
  hint: string | null;
  detected?: DetectedSpec | null;
  grid?: GridSpec | null;
};

/** State the guided flow keeps on the chat session between turns. */
export type GuideState = {
  skipped: string[];
  confirmed: string[];
  focus: EditableField | null;
  language: ReplyLanguage;
  hints: GuideHints;
  /** What the last photo analysis decided, kept so the detected card can show it. */
  analysis: StoredAnalysis | null;
  /** Draft fields the AI filled in from the photos (shown with an "AI" tag). */
  aiFilled: string[];
  /** Edits to a live product, staged until the retailer confirms them. */
  pending: PendingChanges | null;
};

export type PendingChanges = {
  /** Serialised apply-step facts (see apply.ts `Facts`). */
  facts: Record<string, unknown>;
  addPhotos: string[];
  /** Plain sentences describing each staged change. */
  summary: string[];
};

export type StoredAnalysis = {
  grouping: 'same_product_angles' | 'color_variants' | 'different_products';
  colors: Array<{ name: string; hex: string | null; photoCount: number }>;
  photoCount: number;
  /** Photos of other products that were left out of this draft. */
  leftoverCount: number;
  /** Those photos' URLs, so the app can start a separate chat with them. */
  leftoverUrls: string[];
};

/** Photo-derived suggestions: shown as chips, never saved without the retailer's tap. */
export type GuideHints = {
  categoryIds: string[];
  brandIds: string[];
  colors: string[];
  gender: 'her' | 'him' | 'unisex' | null;
};

export const EMPTY_HINTS: GuideHints = { categoryIds: [], brandIds: [], colors: [], gender: null };

export const AGE_CHIPS = AGE_RANGES;

/** The slice of a chat message the language model needs. */
export type ProductChatMessageLike = { role: 'user' | 'assistant'; text: string };
