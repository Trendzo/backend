/**
 * The server must refuse to boot in production without the real payment rails. A missing
 * gateway used to degrade silently into simulated money (orders shipped for free, COD
 * refunds "completed" with no cash moving), so the process now exits at start-up instead.
 * An unset NODE_ENV counts as production: the safe reading of "nobody said it is a dev box".
 */
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { productionBootProblems } from '../src/config/production-readiness.js';

const REAL = {
  NODE_ENV: 'production',
  RAZORPAY_KEY_ID: 'rzp_test_abcdefgh',
  RAZORPAY_KEY_SECRET: 'secretsecret',
  RAZORPAY_WEBHOOK_SECRET: 'whsecretsecret',
  OTP_PROVIDER: 'slide',
  PLATFORM_LEGAL_NAME: 'ClosetX Pvt Ltd',
  PLATFORM_GSTIN: '27AAACC1206D1ZM',
  PLATFORM_ADDRESS: '1 Road, Mumbai',
  PLATFORM_STATE_CODE: '27',
} as const;

describe('productionBootProblems', () => {
  it('is silent outside production (dev and test run without a gateway)', () => {
    expect(productionBootProblems({ ...REAL, NODE_ENV: 'development', RAZORPAY_KEY_ID: undefined })).toEqual([]);
    expect(productionBootProblems({ ...REAL, NODE_ENV: 'test', RAZORPAY_WEBHOOK_SECRET: undefined })).toEqual([]);
  });

  it('accepts a fully configured production environment', () => {
    expect(productionBootProblems(REAL)).toEqual([]);
  });

  it.each(['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] as const)(
    'refuses production without %s and names it',
    (missing) => {
      const problems = productionBootProblems({ ...REAL, [missing]: undefined });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(missing);
    },
  );

  it.each(['PLATFORM_LEGAL_NAME', 'PLATFORM_GSTIN', 'PLATFORM_ADDRESS', 'PLATFORM_STATE_CODE'] as const)(
    'refuses production without ClosetX\'s own identity (%s): it is the seller on commission invoices',
    (missing) => {
      const problems = productionBootProblems({ ...REAL, [missing]: undefined });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(missing);
    },
  );

  it('refuses a state code that is not the one in the GSTIN', () => {
    expect(productionBootProblems({ ...REAL, PLATFORM_STATE_CODE: '29' }).join('\n')).toContain('PLATFORM_STATE_CODE');
  });

  it('refuses a malformed ClosetX GSTIN', () => {
    expect(productionBootProblems({ ...REAL, PLATFORM_GSTIN: 'PLATFORM-GSTIN' }).join('\n')).toContain('PLATFORM_GSTIN');
  });

  it('reports every problem at once, not one per restart', () => {
    const problems = productionBootProblems({
      NODE_ENV: 'production',
      OTP_PROVIDER: 'fake',
    });
    expect(problems.join('\n')).toContain('RAZORPAY_KEY_ID');
    expect(problems.join('\n')).toContain('RAZORPAY_KEY_SECRET');
    expect(problems.join('\n')).toContain('RAZORPAY_WEBHOOK_SECRET');
    expect(problems.join('\n')).toContain('OTP_PROVIDER');
  });
});

const root = path.resolve(__dirname, '..');
const tsx = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const run = (code: string, extra: Record<string, string>, cwd = root) =>
  spawnSync(process.execPath, [tsx, '-e', code], {
    cwd,
    encoding: 'utf8',
    // Never let a mistake here leave a real server listening.
    timeout: 110_000,
    env: {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? '',
      DATABASE_URL: 'postgresql://u:p@localhost/db',
      JWT_ACCESS_SECRET: 'a'.repeat(40),
      JWT_REFRESH_SECRET: 'b'.repeat(40),
      // backend/.env carries real keys and dotenv would load them; '' overrides and reads as unset.
      RAZORPAY_KEY_ID: '',
      RAZORPAY_KEY_SECRET: '',
      RAZORPAY_WEBHOOK_SECRET: '',
      ...extra,
    },
  });

describe('process behaviour', { timeout: 120_000 }, () => {
  it('an unset NODE_ENV is treated as production', () => {
    // Run from a directory with no .env: backend/.env sets NODE_ENV=development for local dev.
    const envFile = pathToFileURL(path.join(root, 'src', 'config', 'env.ts')).href;
    const r = run(`import('${envFile}').then((m) => console.log('ENV=' + m.env.NODE_ENV))`, {}, os.tmpdir());
    expect(r.stdout).toContain('ENV=production');
  });

  it('the server exits non-zero at boot when production has no payment gateway', () => {
    const r = run("import('./src/server.ts')", { NODE_ENV: 'production', OTP_PROVIDER: 'slide', SLIDE_API_KEY: 'k'.repeat(12), SLIDE_APP_WIDGET_ID: 'w'.repeat(10), SLIDE_WEB_WIDGET_ID: 'w'.repeat(10), SLIDE_CLIENT_TOKEN: 't'.repeat(10) });
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toContain('RAZORPAY_KEY_ID');
  });
});
