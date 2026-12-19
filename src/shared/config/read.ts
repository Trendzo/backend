/**
 * Read a numeric knob from `platform_config`. One implementation — it used to be copy-pasted
 * into every module that needed a threshold. A missing row or a non-numeric value falls back
 * to the caller's default.
 */
import { eq } from 'drizzle-orm';
import { platformConfig } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';

export async function readConfigNumber(
  exec: Pick<Executor, 'select'>,
  key: string,
  fallback: number,
): Promise<number> {
  const [row] = await exec
    .select({ value: platformConfig.value })
    .from(platformConfig)
    .where(eq(platformConfig.key, key))
    .limit(1);
  return typeof row?.value === 'number' ? row.value : fallback;
}
