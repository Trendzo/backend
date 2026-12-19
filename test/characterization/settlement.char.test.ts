/**
 * CHARACTERIZATION TESTS: settlement (docs/FINANCE_SYSTEMS_AUDIT_2026-12-18.md, SET-*).
 *
 * These pin what the code does TODAY, including the behaviour the audit calls a defect.
 * SET-F1 and SET-F3 were rewritten as regression tests of their fixes (test/settlement-core.test.ts).
 * The rest are a safety net while Phase 2 rewrites settlement: a failure means behaviour
 * changed. When a phase fixes a finding, its test here is rewritten on purpose, as the
 * regression test of the fix, in the same commit. Never delete one to make a suite green.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { pool } from '@/db/client.js';

let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe('SET-F5: post-payout recoveries are never written', () => {
  it('no source file inserts into post_payout_recoveries', () => {
    const root = resolve(process.cwd(), 'src');
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.ts$/.test(name) && !/schema[\\/]/.test(full) && !/\.test\.ts$/.test(name)) {
          if (/insert\(\s*postPayoutRecoveries\s*\)/.test(readFileSync(full, 'utf8'))) offenders.push(full);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
