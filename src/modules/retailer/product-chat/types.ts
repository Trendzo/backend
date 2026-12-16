import { z } from 'zod';
import { AGE_RANGES } from '../listings/listings.validators.js';

/** Languages the assistant replies in. Product data saved to the listing stays English. */
export const REPLY_LANGUAGES = ['en', 'hi', 'hinglish'] as const;
export type ReplyLanguage = (typeof REPLY_LANGUAGES)[number];

/** Every step the guided conversation can be on, in conversation order. */
export const GUIDE_FIELDS = [
  'photos', 'category', 'gender', 'name', 'description', 'copy', 'structure',
  'colors', 'sizes', 'price', 'stock', 'policy',
  'brand', 'mrp', 'occasion', 'ageGroups', 'mockups', 'review',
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
  | 'choice'   // pick one chip
  | 'text'     // free text or voice
  | 'number'   // a number, free text or voice
  | 'list'     // a short list (colours, sizes): chips add to it, free text sets it
  | 'confirm'  // yes / change
  | 'review';  // everything done, ready to publish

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
};

/** State the guided flow keeps on the chat session between turns. */
export type GuideState = {
  skipped: string[];
  confirmed: string[];
  focus: EditableField | null;
  language: ReplyLanguage;
  hints: GuideHints;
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
