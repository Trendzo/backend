/**
 * Bank statement import: the proof that a payout's money actually left the bank.
 *
 * An admin marks a payout complete with a UTR they read off the bank portal. Importing the
 * bank's own statement CSV closes the loop: each debit line is matched to a payout by UTR and
 * the amount must equal the payout's net, to the paisa. A match stamps `statement_matched_at`;
 * everything else is reported, never guessed at.
 */
import { eq } from 'drizzle-orm';
import { payouts } from '@/db/schema/index.js';
import type { Executor } from '@/shared/db/executor.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';

export type StatementRow = { line: number; utr: string; paise: bigint };
export type ParsedStatement = { rows: StatementRow[]; errors: Array<{ line: number; message: string }> };

const UTR_HEADERS = ['utr', 'utr no', 'utr number', 'reference', 'reference no', 'ref no', 'transaction reference'];
const AMOUNT_HEADERS = ['amount', 'debit', 'debit amount', 'withdrawal', 'withdrawal amount'];

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** "1,23,456.70" / "₹ 500" → paise, without floating point. */
export function rupeesToPaise(raw: string): bigint | null {
  const cleaned = raw.replace(/[₹,\s]/g, '');
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return null;
  return BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0') || '0');
}

export function parseBankStatementCsv(text: string): ParsedStatement {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines[0] ? splitCsvLine(lines[0]).map((h) => h.toLowerCase()) : [];
  const utrCol = header.findIndex((h) => UTR_HEADERS.includes(h));
  const amountCol = header.findIndex((h) => AMOUNT_HEADERS.includes(h));
  if (utrCol < 0 || amountCol < 0) {
    throw new AppError(
      422,
      ErrorCode.ValidationError,
      `CSV needs a UTR column (${UTR_HEADERS.slice(0, 3).join(' / ')}) and an amount column (${AMOUNT_HEADERS.slice(0, 3).join(' / ')})`,
    );
  }
  const rows: StatementRow[] = [];
  const errors: ParsedStatement['errors'] = [];
  lines.slice(1).forEach((raw, i) => {
    const line = i + 2;
    const cells = splitCsvLine(raw);
    const utr = (cells[utrCol] ?? '').replace(/[\s-]/g, '').toUpperCase();
    const paise = rupeesToPaise(cells[amountCol] ?? '');
    if (!utr || paise === null || paise <= 0n) {
      errors.push({ line, message: 'missing UTR or amount is not a positive number' });
      return;
    }
    rows.push({ line, utr, paise });
  });
  return { rows, errors };
}

export type StatementMatch = {
  line: number;
  utr: string;
  result: 'matched' | 'already_matched' | 'unknown_utr' | 'amount_mismatch' | 'not_a_transfer_yet';
  payoutId?: string;
  expectedPaise?: bigint;
};

export async function matchBankStatement(exec: Executor, rows: readonly StatementRow[]): Promise<StatementMatch[]> {
  const out: StatementMatch[] = [];
  for (const row of rows) {
    const [p] = await exec.select().from(payouts).where(eq(payouts.bankConfirmationRef, row.utr)).limit(1);
    if (!p) {
      out.push({ line: row.line, utr: row.utr, result: 'unknown_utr' });
    } else if (p.netPaise !== row.paise) {
      out.push({ line: row.line, utr: row.utr, result: 'amount_mismatch', payoutId: p.id, expectedPaise: p.netPaise });
    } else if (p.status !== 'completed') {
      out.push({ line: row.line, utr: row.utr, result: 'not_a_transfer_yet', payoutId: p.id });
    } else if (p.statementMatchedAt) {
      out.push({ line: row.line, utr: row.utr, result: 'already_matched', payoutId: p.id });
    } else {
      await exec.update(payouts).set({ statementMatchedAt: new Date() }).where(eq(payouts.id, p.id));
      out.push({ line: row.line, utr: row.utr, result: 'matched', payoutId: p.id });
    }
  }
  return out;
}
