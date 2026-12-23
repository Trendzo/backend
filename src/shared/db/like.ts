/** Escape LIKE/ILIKE wildcards so user input is matched literally (`%` and `_` are characters, not patterns). */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
