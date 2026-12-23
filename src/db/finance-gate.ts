/**
 * The deploy gate: run every finance invariant against the database and exit non-zero if any is violated or
 * could not run.
 *
 *   npm run finance:gate              exit 0 only when every check ran and found nothing (gated rows only;
 *                                     history older than the rule is reported, never gated)
 *   npm run finance:gate -- --report  print the same table, always exit 0 (a read-only look before the first gate)
 *
 * It reads; the only thing it writes is its own row in finance_invariant_runs, which is the evidence that the
 * gate ran. It sends no notification: a human is already reading its output.
 */
import 'dotenv/config';
import { pool } from './client.js';
import { INVARIANT_CHECKS } from '@/shared/invariants/checks.js';
import { gatePasses, recordInvariantRun } from '@/shared/invariants/run.js';

const reportOnly = process.argv.includes('--report');
const titles = new Map(INVARIANT_CHECKS.map((c) => [c.key, c.title]));

try {
  const run = await recordInvariantRun({ trigger: 'gate', alert: false });
  for (const r of run.results) {
    const status = r.error ? `ERROR  ${r.error}` : r.count === 0 ? 'ok' : `${r.count} violation(s)`;
    const legacy = r.legacyCount ? `  [+${r.legacyCount} older than the rule, not gated]` : '';
    // eslint-disable-next-line no-console -- CLI output belongs on stdout.
    console.log(`${r.key.padEnd(28)} ${status}${legacy}  (${titles.get(r.key)})`);
    for (const s of r.samples.slice(0, 5)) {
      // eslint-disable-next-line no-console -- CLI output belongs on stdout.
      console.log(`    ${s.id}  ${JSON.stringify(s.detail)}`);
    }
  }
  const pass = gatePasses(run);
  // eslint-disable-next-line no-console -- CLI output belongs on stdout.
  console.log(pass ? 'FINANCE GATE: pass' : `FINANCE GATE: FAIL (${run.gatedViolations} violation(s), ${run.erroredChecks} check(s) could not run)`);
  process.exitCode = pass || reportOnly ? 0 : 1;
} catch (error) {
  console.error('Finance gate could not run:', error);
  process.exitCode = 2;
} finally {
  await pool.end();
}
