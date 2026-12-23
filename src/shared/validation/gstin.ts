/**
 * GSTIN: the 15-character registration number of a taxpayer.
 *
 *   2 digits  state code      5 letters PAN holder   4 digits PAN serial   1 letter PAN check
 *   1 char    entity number   "Z"                    1 char   check character (mod-36 over the first 14)
 *
 * One definition for every place a buyer's GSTIN is taken (checkout, the counter), so a typo is refused where it is
 * typed instead of printing on a tax invoice and failing at the GST portal. The state code decides the place of supply,
 * so it must be a real state or union territory.
 */
import { z } from 'zod';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

/** GST state codes: 01-38 (states and union territories), 97 (other territory), 99 (centre jurisdiction). */
const isGstStateCode = (code: string) => {
  const n = Number(code);
  return (n >= 1 && n <= 38) || n === 97 || n === 99;
};

/** The check character the first 14 characters of a GSTIN call for. */
export function gstinCheckChar(first14: string): string {
  let sum = 0;
  for (let i = 0; i < 14; i += 1) {
    const value = ALPHABET.indexOf(first14.charAt(i));
    if (value < 0) throw new RangeError('GSTIN characters must be 0-9 or A-Z');
    const product = value * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(product / 36) + (product % 36);
  }
  return ALPHABET.charAt((36 - (sum % 36)) % 36);
}

export function isValidGstin(gstin: string): boolean {
  return (
    SHAPE.test(gstin) && isGstStateCode(gstin.slice(0, 2)) && gstinCheckChar(gstin.slice(0, 14)) === gstin.charAt(14)
  );
}

/** A GSTIN as typed: trimmed, upper-cased, and valid (shape, state code and check character). */
export const GstinValueSchema = z
  .string()
  .trim()
  .toUpperCase()
  .refine(isValidGstin, 'Invalid GSTIN');
