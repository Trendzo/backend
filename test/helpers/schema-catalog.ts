/**
 * Normalised catalog of a Postgres `public` schema, for comparing two databases that should
 * be structurally identical (migrations vs. the Drizzle schema).
 *
 * Constraint and index NAMES are ignored on purpose: drizzle-kit names a foreign key
 * `x_y_fk` while hand-written migrations say `x_y_fkey`; the name is cosmetic, the
 * definition is not. Triggers and the `drizzle` bookkeeping schema are out of scope:
 * drizzle cannot model triggers, and migrations are free to add them.
 */
import type { Pool } from 'pg';

export type Catalog = Record<'columns' | 'constraints' | 'indexes' | 'enums', string[]>;

const QUERIES: Record<keyof Catalog, string> = {
  columns: `SELECT table_name || '.' || column_name || ' ' || udt_name || ' null=' || is_nullable
                   || ' default=' || coalesce(column_default, '') AS item
              FROM information_schema.columns WHERE table_schema = 'public'`,
  constraints: `SELECT c.conrelid::regclass::text || ' ' || pg_get_constraintdef(c.oid) AS item
                  FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
                 WHERE n.nspname = 'public'`,
  indexes: `SELECT tablename || ' ' || regexp_replace(indexdef, '^(CREATE (?:UNIQUE )?INDEX) \\S+ ON', '\\1 ON') AS item
              FROM pg_indexes WHERE schemaname = 'public'`,
  enums: `SELECT t.typname || ' = ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) AS item
            FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY t.typname`,
};

export async function readCatalog(pool: Pool): Promise<Catalog> {
  const out = {} as Catalog;
  for (const key of Object.keys(QUERIES) as (keyof Catalog)[]) {
    const { rows } = await pool.query<{ item: string }>(QUERIES[key]);
    out[key] = rows.map((r) => r.item).sort();
  }
  return out;
}

/** Lines present on only one side, labelled by which. Empty array = identical. */
export function diffCatalogs(migrated: Catalog, reference: Catalog): string[] {
  const lines: string[] = [];
  for (const key of Object.keys(QUERIES) as (keyof Catalog)[]) {
    const left = [...migrated[key]];
    const right = [...reference[key]];
    for (const item of left) {
      const at = right.indexOf(item);
      if (at >= 0) right.splice(at, 1);
      else lines.push(`[${key}] only in MIGRATIONS: ${item}`);
    }
    for (const item of right) lines.push(`[${key}] only in DRIZZLE SCHEMA: ${item}`);
  }
  return lines;
}
