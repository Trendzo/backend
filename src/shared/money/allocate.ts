/**
 * Money allocation — the one place that splits an integer amount of paise across lines.
 *
 * `Math.floor(total * w / sum)` per line loses paise (the lines add up to less than the
 * total) and every call site then "fixes" the difference its own way. This is the shared
 * replacement: largest-remainder apportionment, so the shares always add up to the total
 * exactly, are never negative, and no line is more than one paisa from its exact share.
 *
 * Pure and deterministic. Arithmetic is done in BigInt: `total * weight` easily passes
 * 2^53 for a large order (₹1 crore x a ₹1 lakh line).
 */

const isNonNegativeInt = (n: number) => Number.isSafeInteger(n) && n >= 0;

/**
 * Split `total` paise across `weights` in proportion.
 *
 * - Result has one entry per weight; entries are integers >= 0 and sum to `total`.
 * - A zero-weight line never receives anything.
 * - Ties on the remainder go to the larger weight, then to the earlier line, so the
 *   result is reproducible (invoice and credit note must agree on the same split).
 * - Throws RangeError for input it cannot allocate (negative/fractional values, or a
 *   positive total with no positive weight) rather than guessing.
 */
export function allocateProportional(total: number, weights: readonly number[]): number[] {
  if (!isNonNegativeInt(total)) {
    throw new RangeError(`allocateProportional: total must be a non-negative integer, got ${total}`);
  }
  for (const w of weights) {
    if (!isNonNegativeInt(w)) {
      throw new RangeError(`allocateProportional: weights must be non-negative integers, got ${w}`);
    }
  }
  if (total === 0) return weights.map(() => 0);

  const weightSum = weights.reduce((a, w) => a + BigInt(w), 0n);
  if (weightSum === 0n) {
    throw new RangeError('allocateProportional: cannot allocate a positive total across zero weight');
  }

  const bigTotal = BigInt(total);
  const shares = weights.map((w, index) => {
    const exact = bigTotal * BigInt(w);
    return { index, weight: w, floor: exact / weightSum, remainder: exact % weightSum };
  });

  const allocated = shares.reduce((a, s) => a + s.floor, 0n);
  let leftover = Number(bigTotal - allocated);

  // Fewer leftover paise than lines with a non-zero remainder (they sum to leftover x weightSum
  // with each < weightSum), so a zero-weight line, whose remainder is 0, is never reached.
  const order = [...shares].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    if (a.weight !== b.weight) return b.weight - a.weight;
    return a.index - b.index;
  });

  const out = shares.map((s) => Number(s.floor));
  for (const s of order) {
    if (leftover === 0) break;
    out[s.index] = (out[s.index] as number) + 1;
    leftover -= 1;
  }
  return out;
}

/**
 * The part of a line's `total` that `qty` of its `lineQty` units account for, given the units and the amount already
 * taken back by earlier returns. Each unit is worth its pro rata share, rounded; the unit that completes the line takes
 * whatever is left, so any number of partial returns add up to the line exactly (3 x 66.67 on 200.00 is 67+67+66, not 201).
 */
export function proRataShare(total: number, lineQty: number, qty: number, doneQty: number, doneAmount: number): number {
  if (doneQty + qty >= lineQty) return total - doneAmount;
  return Math.min(total - doneAmount, Math.round((total * qty) / lineQty));
}

/**
 * Round paise to the nearest whole rupee (100 paise); halves round away from zero, so a
 * credit note rounds by the same rule as the invoice it reverses. The caller derives the
 * round-off line as `rounded - original`.
 */
export function roundToRupee(paise: number): number {
  if (!Number.isSafeInteger(paise)) {
    throw new RangeError(`roundToRupee: paise must be an integer, got ${paise}`);
  }
  const abs = Math.abs(paise);
  const rounded = Math.floor((abs + 50) / 100) * 100;
  return paise < 0 ? -rounded || 0 : rounded;
}
