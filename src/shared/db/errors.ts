/** True for a Postgres unique-violation (23505), whether it surfaces directly or wrapped as `cause` by the driver. */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.code === '23505' || e?.cause?.code === '23505';
}

/** True when Postgres rejected a write because of the named constraint, directly or as the driver's `cause`. */
export function violatesConstraint(err: unknown, constraint: string): boolean {
  const e = err as { constraint?: string; cause?: { constraint?: string } } | null;
  return e?.constraint === constraint || e?.cause?.constraint === constraint;
}
