import type { CrmPhone } from '../../db/types.js';

/**
 * Last ten digits of a number — the identity used to decide two entries are the same phone.
 * `+91 98262 20716`, `098262 20716` and `9826220716` all collapse to `9826220716`.
 */
export function phoneKey(number: string): string {
  const digits = number.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/**
 * Store form of a number: digits only, with the trunk `0` / `91` country prefix removed from
 * 11/12-digit Indian numbers (`098262 20716`, `+91 98262 20716` -> `9826220716`). Anything that
 * isn't one of those shapes (STD-coded landlines, odd lengths) is kept as typed, digits only.
 */
export function normalisePhone(number: string): string {
  const d = number.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) return d.slice(2);
  if (d.length === 11 && d.startsWith('0')) return d.slice(1);
  return d;
}

/**
 * Merge freshly collected numbers into a lead's list. A number already on file is kept as is,
 * except that a label is filled in if the stored one was blank (a rep learning "that's the
 * owner's number" should not have to delete and re-add it).
 */
export function mergePhones(
  existing: readonly CrmPhone[],
  incoming: readonly { number: string; label?: string | null | undefined; source: CrmPhone['source'] }[],
  at: string,
): { phones: CrmPhone[]; added: string[] } {
  const phones = existing.map((p) => ({ ...p }));
  const added: string[] = [];
  for (const entry of incoming) {
    const key = phoneKey(entry.number);
    if (!key) continue;
    const hit = phones.find((p) => phoneKey(p.number) === key);
    if (hit) {
      if (!hit.label && entry.label) hit.label = entry.label;
      continue;
    }
    const stored = normalisePhone(entry.number);
    phones.push({ number: stored, label: entry.label ?? null, source: entry.source, at });
    added.push(stored);
  }
  return { phones, added };
}
