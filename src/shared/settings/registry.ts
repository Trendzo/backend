/**
 * Admin-editable platform settings: ONE declaration per knob, used by every reader, by the
 * admin API (validation, defaults, labels) and by the portal's generic settings page (which
 * renders straight from this metadata, so adding a setting needs no UI work).
 *
 * Values live in `platform_config` (key -> jsonb). A missing or malformed row reads as the
 * declared default, so a fresh database behaves exactly like a configured one.
 */
import { eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db/client.js';
import { platformConfig } from '@/db/schema/index.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export type SettingGroup = 'signup' | 'verification' | 'store_defaults' | 'accounts';
export type SettingInput = 'toggle' | 'int' | 'bp' | 'paise' | 'enum' | 'multi';
export type SettingOption = { value: string; label: string };

export interface SettingDef<T = unknown> {
  key: string;
  group: SettingGroup;
  /** Sub-heading inside a group (admin page card). */
  section: string;
  label: string;
  help?: string;
  input: SettingInput;
  options?: readonly SettingOption[];
  min?: number;
  max?: number;
  schema: z.ZodType<T>;
  default: T;
}

const REGISTRY = new Map<string, SettingDef>();

type Meta = { group: SettingGroup; section: string; label: string; help?: string };

function register<T>(def: SettingDef<T>): SettingDef<T> {
  if (REGISTRY.has(def.key)) throw new Error(`Duplicate setting key: ${def.key}`);
  REGISTRY.set(def.key, def as SettingDef);
  return def;
}

export const toggle = (key: string, meta: Meta, dflt: boolean) =>
  register<boolean>({ key, ...meta, input: 'toggle', schema: z.boolean(), default: dflt });

export const int = (
  key: string,
  meta: Meta & { min?: number; max?: number; input?: 'int' | 'bp' | 'paise' },
  dflt: number,
) => {
  const min = meta.min ?? 0;
  const max = meta.max ?? 1_000_000;
  return register<number>({
    key,
    group: meta.group,
    section: meta.section,
    label: meta.label,
    ...(meta.help ? { help: meta.help } : {}),
    input: meta.input ?? 'int',
    min,
    max,
    schema: z.number().int().min(min).max(max),
    default: dflt,
  });
};

export const choice = <V extends string>(
  key: string,
  meta: Meta,
  options: readonly { value: V; label: string }[],
  dflt: V,
) =>
  register<V>({
    key,
    ...meta,
    input: 'enum',
    options,
    schema: z.enum(options.map((o) => o.value) as [V, ...V[]]),
    default: dflt,
  });

/** `mustInclude`: values the admin cannot untick (the platform cannot run without them). */
export const multi = <V extends string>(
  key: string,
  meta: Meta,
  options: readonly { value: V; label: string }[],
  dflt: readonly V[],
  mustInclude: readonly V[] = [],
) =>
  register<V[]>({
    key,
    ...meta,
    input: 'multi',
    options,
    schema: z
      .array(z.enum(options.map((o) => o.value) as [V, ...V[]]))
      .max(options.length)
      .refine((v) => new Set(v).size === v.length, 'Each option can be chosen once')
      .refine(
        (v) => mustInclude.every((m) => v.includes(m)),
        `Always required: ${mustInclude.join(', ')}`,
      ),
    default: [...dflt],
  });

type Values<D extends Record<string, SettingDef>> = {
  [K in keyof D]: D[K] extends SettingDef<infer T> ? T : never;
};

/** Current value of each setting in `defs` (defaults for anything missing or invalid). */
export async function readSettings<D extends Record<string, SettingDef>>(defs: D): Promise<Values<D>> {
  const keys = Object.values(defs).map((d) => d.key);
  const rows = await db.query.platformConfig.findMany({ where: inArray(platformConfig.key, keys) });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(defs)) {
    const parsed = def.schema.safeParse(byKey.get(def.key));
    out[name] = parsed.success ? parsed.data : def.default;
  }
  return out as Values<D>;
}

export async function readSetting<T>(def: SettingDef<T>): Promise<T> {
  return (await readSettings({ v: def })).v;
}

/** Every registered setting with its current value, for the admin page. */
export async function listSettings() {
  const defs = [...REGISTRY.values()];
  const values = await readSettings(Object.fromEntries(defs.map((d) => [d.key, d])));
  return defs.map((d) => ({
    key: d.key,
    group: d.group,
    section: d.section,
    label: d.label,
    help: d.help ?? null,
    input: d.input,
    options: d.options ?? null,
    min: d.min ?? null,
    max: d.max ?? null,
    default: d.default,
    value: values[d.key],
  }));
}

/** Validate and persist a `{ key: value }` patch atomically, recording who changed what. */
export async function writeSettings(adminId: string, patch: Record<string, unknown>) {
  const entries = Object.entries(patch);
  if (entries.length === 0) throw new AppError(422, ErrorCode.ValidationError, 'Nothing to update');
  const parsed: Array<[SettingDef, unknown]> = entries.map(([key, raw]) => {
    const def = REGISTRY.get(key);
    if (!def) throw new AppError(422, ErrorCode.ValidationError, `Unknown setting: ${key}`);
    const r = def.schema.safeParse(raw);
    if (!r.success) {
      throw new AppError(422, ErrorCode.ValidationError, `${def.label}: ${r.error.issues[0]?.message ?? 'invalid value'}`);
    }
    return [def, r.data];
  });
  await db.transaction(async (tx) => {
    for (const [def, value] of parsed) {
      const existing = await tx.query.platformConfig.findFirst({ where: eq(platformConfig.key, def.key) });
      if (existing) {
        await tx
          .update(platformConfig)
          .set({ value, priorValue: existing.value, lastChangedAdminId: adminId, lastChangedAt: sql`now()` })
          .where(eq(platformConfig.key, def.key));
      } else {
        await tx
          .insert(platformConfig)
          .values({ key: def.key, value, description: def.label, lastChangedAdminId: adminId });
      }
    }
  });
}
