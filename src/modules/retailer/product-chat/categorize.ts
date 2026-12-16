/**
 * Model-assisted category pick for text the retailer volunteered ("salwar suit", "kurti").
 *
 * Word matching alone can be confidently wrong: "night suit" contains the whole label "Suits",
 * so it scores as a strong match for Formalwear/Suits. A model that can see the whole (short)
 * leaf list and is allowed to answer "nothing fits" does much better. It only runs for a
 * category the retailer actually named and only when the text is not an exact label, so the
 * list is not sent with every turn.
 */
import { z } from 'zod';
import { generateStructured } from '@/shared/ai-text.js';
import { tokens, type Candidate } from './resolve.js';

const Pick = z.object({
  best: z.number().int().nullable().optional(),
  alternatives: z.array(z.number().int()).max(4).optional(),
});

const JSON_SCHEMA = {
  type: 'object',
  properties: {
    best: { type: 'integer', nullable: true },
    alternatives: { type: 'array', items: { type: 'integer' } },
  },
  required: ['best', 'alternatives'],
} as const;

const SYSTEM = [
  'You file a clothing product from an Indian shop into a fixed category list.',
  'Choose the single best entry number for what the retailer described, or null when NOTHING in the list is a correct home for it.',
  'Never pick a loosely related entry just to return something: for example "saree" or "lehenga" are not "Suits", and "night suit" is not "Formalwear > Suits".',
  'Hindi, Hinglish and everyday words are fine (kurti = kurta, pant = pants, tee = t-shirt).',
  'Prefer an entry made for the stated audience; "unisex" entries fit anyone.',
  'alternatives: up to 3 other entry numbers that could also be right (can be empty).',
].join('\n');

/** One entry per category id; the him-rail alias of a label is just another name for the same row. */
function uniqueById(candidates: Candidate[]): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

/** The text names a category exactly (ignoring audience words); no model needed. */
export function exactCategory(text: string, candidates: Candidate[]): Candidate | null {
  const wanted = [...new Set(tokens(text).filter((t) => !AUDIENCE.has(t)))].sort().join(' ');
  if (!wanted) return null;
  const hits = candidates.filter((c) => [...new Set(tokens(c.label))].sort().join(' ') === wanted);
  const ids = new Set(hits.map((h) => h.id));
  return ids.size === 1 ? hits[0]! : null;
}
const AUDIENCE = new Set(['women', 'woman', 'womens', 'lady', 'ladie', 'girl', 'female', 'men', 'man', 'mens', 'gent', 'boy', 'male', 'kid', 'unisex']);

export type CategoryPick = { best: Candidate | null; alternatives: Candidate[] };

/** `null` means the model could not be used (caller falls back to word matching). */
export async function pickCategory(input: {
  text: string; genderHint: string | null; candidates: Candidate[]; signal?: AbortSignal | undefined;
}): Promise<CategoryPick | null> {
  const list = uniqueById(input.candidates);
  const rows = list.map((c, i) => `${i + 1}. ${c.parentLabel ?? ''} > ${c.label} (${c.gender ?? 'unisex'})`);
  try {
    const result = await generateStructured({
      label: 'product_chat_category', system: SYSTEM,
      parts: [{ text: `Categories:\n${rows.join('\n')}\n\nAudience: ${input.genderHint ?? 'not stated'}\nRetailer said: ${input.text}` }],
      jsonSchema: JSON_SCHEMA, validate: Pick, signal: input.signal, maxOutputTokens: 256,
    });
    const at = (n: number | null | undefined) => (n && n >= 1 && n <= list.length ? list[n - 1]! : null);
    const best = at(result.best);
    const alternatives = (result.alternatives ?? []).map(at)
      .filter((c): c is Candidate => !!c && c.id !== best?.id);
    return { best, alternatives };
  } catch (error) {
    if (input.signal?.aborted) throw error;
    return null;
  }
}
