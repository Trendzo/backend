/**
 * Turn the words a retailer (or the model) used into catalogue IDs, on the server.
 *
 * The model is never shown the category or brand lists and never asked for IDs: it returns
 * plain English text ("women kurta set", "Nike") and this module finds the real row. That
 * keeps the prompt small and the IDs trustworthy — an ID only ever comes from our own table.
 */

export type Candidate = {
  id: string;
  label: string;
  /** Parent category label, to disambiguate "Tops" under Women vs Men. */
  parentLabel?: string | null;
  gender?: string | null;
};

export type Resolution = {
  /** Set only when exactly one candidate clearly wins. */
  match: Candidate | null;
  /** Best candidates in score order (≤ 4), for a "which one?" chip question. */
  options: Candidate[];
};

const STOP_WORDS = new Set(['and', 'for', 'the', 'a', 'an', 'of', 'in', 'wear', 'set', 'sets']);
/** Words that only say who a garment is for; they steer scoring but are not the category. */
const GENDER_WORDS: Record<string, string> = {
  women: 'her', woman: 'her', womens: 'her', ladie: 'her', lady: 'her', girl: 'her', female: 'her',
  men: 'him', man: 'him', mens: 'him', gent: 'him', boy: 'him', male: 'him',
};

function singular(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.endsWith('sses') || /(ch|sh|x|z)es$/.test(token)) return token.slice(0, -2); // dresses -> dress
  if (token.endsWith('ss') || token.endsWith('us')) return token;
  return token.endsWith('s') ? token.slice(0, -1) : token;
}

/** Lowercase, drop punctuation (keeps Devanagari letters), singularise, drop filler words. */
export function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/['\u2019]/g, '') // women's -> womens
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map(singular)
    .filter((t) => !STOP_WORDS.has(t));
}

function score(queryTokens: string[], candidate: Candidate): number {
  const label = tokens(candidate.label);
  if (label.length === 0 || queryTokens.length === 0) return 0;
  const labelSet = new Set(label);
  const querySet = new Set(queryTokens);
  const common = [...labelSet].filter((t) => querySet.has(t)).length;
  if (common === 0) return 0;
  let s = 0;
  if (labelSet.size === querySet.size && common === labelSet.size) s = 100; // exact
  else if (common === labelSet.size) s = 80; // every label word was said ("kurta" in "cotton kurta")
  else s = Math.round(60 * (common / labelSet.size) * (common / querySet.size) + 10);
  const parent = candidate.parentLabel ? tokens(candidate.parentLabel) : [];
  if (parent.some((t) => querySet.has(t))) s += 5;
  return s;
}

/**
 * Best candidate(s) for `text`. A match is reported only when it clearly beats the rest;
 * anything ambiguous comes back as options so the retailer picks.
 */
export function resolveText(text: string, candidates: Candidate[], genderHint?: string | null): Resolution {
  const words = tokens(text);
  const inferredGender = words.map((w) => GENDER_WORDS[w]).find(Boolean) ?? genderHint ?? null;
  const queryTokens = words.filter((w) => !GENDER_WORDS[w]);
  const scored = candidates
    .map((c) => {
      let s = score(queryTokens, c);
      // Prefer a category made for the stated gender; a shared (unisex) node is neutral.
      if (s > 0 && inferredGender && c.gender && c.gender !== 'unisex') s += c.gender === inferredGender ? 8 : -25;
      return { c, s };
    })
    .filter((x) => x.s >= 40)
    .sort((a, b) => b.s - a.s || a.c.label.localeCompare(b.c.label));
  const options = scored.slice(0, 4).map((x) => x.c);
  const [top, second] = scored;
  const clear = !!top && top.s >= 80 && (!second || top.s - second.s >= 15);
  return { match: clear ? top.c : null, options };
}
