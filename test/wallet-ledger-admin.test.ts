/**
 * Phase 7.1 to 7.3: one wallet writer with an actor and an idempotency key on every movement; admin
 * adjustments and gift cards behind a cap, a reason, maker-checker and an audit row; a closed account's
 * balance moving into its payout through the ledger.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import {
  adminAccounts,
  auditLog,
  consumers,
  consumerWallets,
  giftCards,
  loyaltyTransactions,
  moneyApprovals,
  platformConfig,
  walletPayouts,
  walletTransactions,
} from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { sweepClosedWallets } from '@/shared/wallet/closure.js';
import { auth, body, createMoneyWorld, data, expectSingleWinner, freezeClock, raceAll, unfreezeClock } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
afterEach(() => unfreezeClock());

const KINDS = ['wallet_adjust', 'loyalty_adjust', 'gift_card_issue', 'wallet_payout'];
async function setThresholds(value: number | null) {
  for (const k of KINDS) {
    const key = `approval_threshold_paise.${k}`;
    if (value === null) await db.delete(platformConfig).where(eq(platformConfig.key, key));
    else await db.insert(platformConfig).values({ key, value }).onConflictDoUpdate({ target: platformConfig.key, set: { value } });
  }
}
const BIG = 10_000_000_000;
let keySeq = 0;
const key = () => `test-key-${Date.now()}-${++keySeq}`;

const admin = (token: string, url: string, payload: unknown = {}) =>
  app.inject({ method: 'POST', url: `/api/v1/admin${url}`, headers: auth(token), payload: payload as object });

async function secondAdmin() {
  const id = newId(IdPrefix.Admin);
  await db.insert(adminAccounts).values({
    id,
    email: `checker+${id}@test.local`,
    passwordHash: 'x'.repeat(20),
    subRole: 'super_admin',
  });
  return signAccessToken({ sub: id, kind: 'admin', subRole: 'super_admin' });
}

const walletOf = async (consumerId: string) =>
  (await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, consumerId) }))?.balancePaise ?? 0;

describe('the wallet has one writer', () => {
  it('no source file other than apply-delta writes the wallet tables or the loyalty ledger', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts')) {
          const src = readFileSync(p, 'utf8');
          const writesWallet = /\.(insert|update)\(\s*(consumerWallets|walletTransactions)\s*\)/.test(src);
          const writesLoyalty = /\.(insert|update)\(\s*(consumerLoyalty|loyaltyTransactions)\s*\)/.test(src);
          const home = /shared[\\/](wallet|loyalty)[\\/](apply-delta|ensure-wallet)\.ts$/.test(p);
          if ((writesWallet || writesLoyalty) && !home) offenders.push(p.replace(resolve('src') + '\\', '').replace(/\\/g, '/'));
        }
      }
    };
    walk(resolve('src'));
    expect(offenders).toEqual([]);
  });
});

describe('admin wallet adjustment', () => {
  const adjust = (token: string, consumerId: string, payload: Record<string, unknown>) =>
    admin(token, `/loyalty/consumers/${consumerId}/wallet/adjust`, payload);

  it('credits once per idempotency key: a retry returns the movement already made', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const payload = { amountPaise: 5_000, reason: 'goodwill credit', idempotencyKey: key() };
    const first = await adjust(w.adminToken, w.consumerId, payload);
    expect(first.statusCode, first.body).toBe(200);
    const second = await adjust(w.adminToken, w.consumerId, payload);
    expect(second.statusCode, second.body).toBe(200);
    expect(data(second).replayed).toBe(true);
    expect(await walletOf(w.consumerId)).toBe(5_000);

    const wallet = await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, w.consumerId) });
    const rows = await db.select().from(walletTransactions).where(eq(walletTransactions.walletId, wallet!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'adjustment', actorKind: 'admin', actorId: w.adminId, note: 'goodwill credit' });
    const audits = await db.select().from(auditLog).where(and(eq(auditLog.action, 'wallet.adjust'), eq(auditLog.actorId, w.adminId)));
    expect(audits.filter((a) => (a.after as { consumerId?: string })?.consumerId === w.consumerId)).toHaveLength(1);
  });

  it('the same key with a different amount is a conflict, not a second movement', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const k = key();
    expect((await adjust(w.adminToken, w.consumerId, { amountPaise: 700, reason: 'first request', idempotencyKey: k })).statusCode).toBe(200);
    const clash = await adjust(w.adminToken, w.consumerId, { amountPaise: 900, reason: 'changed request', idempotencyKey: k });
    expect(clash.statusCode).toBe(409);
    expect(await walletOf(w.consumerId)).toBe(700);
  });

  it('ten parallel requests with one key move the money once', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const payload = { amountPaise: 1_234, reason: 'double click', idempotencyKey: key() };
    const { fulfilled } = await raceAll(10, () => adjust(w.adminToken, w.consumerId, payload));
    expect(fulfilled.every((r) => r.statusCode === 200)).toBe(true);
    expect(await walletOf(w.consumerId)).toBe(1_234);
  });

  it('refuses a missing reason, an amount over the cap and a debit that would go below zero', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    expect((await adjust(w.adminToken, w.consumerId, { amountPaise: 100, idempotencyKey: key() })).statusCode).toBe(422);
    const over = await adjust(w.adminToken, w.consumerId, { amountPaise: 99_999_900, reason: 'typo of a crore', idempotencyKey: key() });
    expect(over.statusCode).toBe(422);
    expect(await walletOf(w.consumerId)).toBe(0);
    const below = await adjust(w.adminToken, w.consumerId, { amountPaise: -100, reason: 'take back', idempotencyKey: key() });
    expect(below.statusCode).toBe(409);
  });

  it('above the threshold a second admin must approve, exactly once', async () => {
    const w = await createMoneyWorld(app);
    const checker = await secondAdmin();
    await setThresholds(1_000);
    try {
      const payload = { amountPaise: 5_000, reason: 'large goodwill', idempotencyKey: key() };
      const first = await adjust(w.adminToken, w.consumerId, payload);
      expect(first.statusCode).toBe(403);
      const approvalId = body(first).error.details.approvalId as string;
      expect(await walletOf(w.consumerId)).toBe(0);
      expect((await admin(checker, `/money-approvals/${approvalId}/approve`)).statusCode).toBe(200);
      const done = await adjust(w.adminToken, w.consumerId, { ...payload, approvalId });
      expect(done.statusCode, done.body).toBe(200);
      expect(await walletOf(w.consumerId)).toBe(5_000);
      const [consumed] = await db.select().from(moneyApprovals).where(eq(moneyApprovals.id, approvalId));
      expect(consumed!.status).toBe('consumed');
      // The approval covered that request only: another key needs its own.
      const other = await adjust(w.adminToken, w.consumerId, { ...payload, idempotencyKey: key(), approvalId });
      expect(other.statusCode).toBe(409);
    } finally {
      await setThresholds(BIG);
    }
  });
});

describe('admin points adjustment', () => {
  const adjust = (token: string, consumerId: string, payload: Record<string, unknown>) =>
    admin(token, `/loyalty/consumers/${consumerId}/loyalty/adjust`, payload);

  it('is keyed, attributed and answers with the balance it made, not the latest row', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const payload = { points: 50, reason: 'apology points', idempotencyKey: key() };
    const first = await adjust(w.adminToken, w.consumerId, payload);
    expect(first.statusCode, first.body).toBe(200);
    expect(data(first).balancePoints).toBe(50);
    const replay = await adjust(w.adminToken, w.consumerId, payload);
    expect(data(replay)).toMatchObject({ balancePoints: 50, replayed: true });
    const rows = await db.select().from(loyaltyTransactions).where(eq(loyaltyTransactions.consumerId, w.consumerId));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'adjustment', actorKind: 'admin', actorId: w.adminId });
    // Over the cap by value.
    const huge = await adjust(w.adminToken, w.consumerId, { points: 9_999_999, reason: 'typo', idempotencyKey: key() });
    expect(huge.statusCode).toBe(422);
    // Below zero.
    expect((await adjust(w.adminToken, w.consumerId, { points: -500, reason: 'take back', idempotencyKey: key() })).statusCode).toBe(409);
  });
});

describe('gift cards', () => {
  const issue = (token: string, consumerId: string, payload: Record<string, unknown>) =>
    admin(token, `/consumers/${consumerId}/gift-cards`, payload);
  const redeem = (token: string, code: string) =>
    app.inject({ method: 'POST', url: '/api/v1/consumer/gift-cards/redeem', headers: auth(token), payload: { code } });

  it('issuing is capped, gated, audited and keyed: a retry returns the same card', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const payload = { balancePaise: 20_000, expiresOn: '2099-01-01', reason: 'launch gift', idempotencyKey: key() };
    const first = await issue(w.adminToken, w.consumerId, payload);
    expect(first.statusCode, first.body).toBe(200);
    const second = await issue(w.adminToken, w.consumerId, payload);
    expect(data(second)).toMatchObject({ id: data(first).id, code: data(first).code, replayed: true });
    expect(await db.select().from(giftCards).where(eq(giftCards.consumerId, w.consumerId))).toHaveLength(1);
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.action, 'gift_card.issue'), eq(auditLog.resourceId, data(first).id)));
    expect(audit).toHaveLength(1);
    // A different amount under the same key is refused, and so is a card over the cap.
    expect((await issue(w.adminToken, w.consumerId, { ...payload, balancePaise: 30_000 })).statusCode).toBe(409);
    expect((await issue(w.adminToken, w.consumerId, { ...payload, idempotencyKey: key(), balancePaise: 90_000_000 })).statusCode).toBe(422);
  });

  it('redeeming credits the wallet once, through the ledger, even when raced', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const card = data(await issue(w.adminToken, w.consumerId, { balancePaise: 15_000, expiresOn: '2099-01-01', reason: 'launch gift', idempotencyKey: key() }));
    const raced = await raceAll(6, () => redeem(w.consumerToken, card.code));
    expectSingleWinner(raced.fulfilled);
    expect(await walletOf(w.consumerId)).toBe(15_000);
    const wallet = await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, w.consumerId) });
    const [row] = await db.select().from(walletTransactions).where(eq(walletTransactions.walletId, wallet!.id));
    expect(row).toMatchObject({ kind: 'gift_card_credit', actorKind: 'consumer', actorId: w.consumerId, refGiftCardId: card.id, idempotencyKey: `giftcard:${card.id}:redeem` });
  });

  it('a card valid today (India) can be redeemed at 00:30 IST, when the UTC date is still yesterday', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    const card = data(await issue(w.adminToken, w.consumerId, { balancePaise: 5_000, expiresOn: '2026-12-23', reason: 'launch gift', idempotencyKey: key() }));
    freezeClock('2026-12-22T19:00:00Z'); // 00:30 on 23 Dec in India
    const res = await redeem(w.consumerToken, card.code);
    expect(res.statusCode, res.body).toBe(200);
    freezeClock('2026-12-23T19:00:00Z'); // 24 Dec in India: expired
    const w2 = await createMoneyWorld(app);
    unfreezeClock();
    const expired = data(await issue(w.adminToken, w2.consumerId, { balancePaise: 5_000, expiresOn: '2026-12-23', reason: 'launch gift', idempotencyKey: key() }));
    freezeClock('2026-12-23T19:00:00Z');
    expect((await redeem(w2.consumerToken, expired.code)).statusCode).toBe(409);
  });
});

describe('closing an account', () => {
  const close = (w: { adminToken: string; consumerId: string }) =>
    admin(w.adminToken, `/consumers/${w.consumerId}/close`, { reason: 'user asked to close the account' });
  async function fund(w: Awaited<ReturnType<typeof createMoneyWorld>>, amountPaise: number) {
    const res = await admin(w.adminToken, `/loyalty/consumers/${w.consumerId}/wallet/adjust`, { amountPaise, reason: 'seed the wallet', idempotencyKey: key() });
    expect(res.statusCode, res.body).toBe(200);
  }

  it('moves the whole balance into one payout through the ledger, in the closing transaction', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    await fund(w, 12_345);
    const res = await close(w);
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res)).toMatchObject({ walletPayoutPaise: 12_345 });
    expect(await walletOf(w.consumerId)).toBe(0);

    const [payout] = await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId));
    expect(payout).toMatchObject({ balancePaise: 12_345, status: 'pending_claim' });
    const wallet = await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, w.consumerId) });
    const ledger = await db.select().from(walletTransactions).where(eq(walletTransactions.walletId, wallet!.id));
    const debit = ledger.find((r) => r.refWalletPayoutId === payout!.id);
    expect(debit).toMatchObject({ kind: 'debit', amountPaise: -12_345, balanceAfterPaise: 0, actorKind: 'admin' });
    // Closing twice is refused and does not open a second payout.
    expect((await close(w)).statusCode).toBe(409);
    expect(await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId))).toHaveLength(1);
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.action, 'consumer.close'), eq(auditLog.resourceId, w.consumerId)));
    expect(audit).toHaveLength(1);
  });

  it('two concurrent closes make one payout', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    await fund(w, 4_000);
    const raced = await raceAll(4, () => close(w));
    expectSingleWinner(raced.fulfilled);
    expect(await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId))).toHaveLength(1);
    expect(await walletOf(w.consumerId)).toBe(0);
  });

  it('an account with nothing in the wallet opens no payout', async () => {
    const w = await createMoneyWorld(app);
    const res = await close(w);
    expect(res.statusCode, res.body).toBe(200);
    expect(data(res).walletPayoutId).toBeNull();
    expect(await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId))).toHaveLength(0);
  });

  it('money that lands after the close joins the claimable payout through the sweep', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    await fund(w, 3_000);
    await close(w);
    // A refund still in flight reaches the wallet of the closed account.
    const wallet = await db.query.consumerWallets.findFirst({ where: eq(consumerWallets.consumerId, w.consumerId) });
    const { applyWalletDelta } = await import('@/shared/wallet/apply-delta.js');
    await db.transaction((tx) =>
      applyWalletDelta(tx, { consumerId: w.consumerId, deltaPaise: 700, kind: 'refund_credit', actor: { kind: 'system' }, idempotencyKey: `late:${wallet!.id}:${Date.now()}` }),
    );
    expect(await walletOf(w.consumerId)).toBe(700);
    expect(await sweepClosedWallets()).toBeGreaterThanOrEqual(1);
    expect(await walletOf(w.consumerId)).toBe(0);
    const payouts = await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId));
    expect(payouts).toHaveLength(1);
    expect(payouts[0]!.balancePaise).toBe(3_700);
  });

  it('the payout is paid with a unique bank reference, and cannot be escheated while the claim window is open', async () => {
    const w = await createMoneyWorld(app);
    const w2 = await createMoneyWorld(app);
    await setThresholds(BIG);
    await fund(w, 2_000);
    await fund(w2, 2_500);
    await close(w);
    await close(w2);
    const [p1] = await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId));
    const [p2] = await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w2.consumerId));

    expect((await admin(w.adminToken, `/wallet-payouts/${p1!.id}/escheat`, { reason: 'unclaimed balance' })).statusCode).toBe(409);
    expect((await admin(w.adminToken, `/wallet-payouts/${p1!.id}/paid`, { utr: 'HDFC000000000001' })).statusCode).toBe(409); // not disbursing yet
    expect((await admin(w.adminToken, `/wallet-payouts/${p1!.id}/disburse`, { bankAccountRef: 'HDFC 1234567890', reason: 'consumer gave bank details' })).statusCode).toBe(200);
    expect((await admin(w.adminToken, `/wallet-payouts/${p1!.id}/paid`, { utr: 'bad' })).statusCode).toBe(422);
    const paid = await admin(w.adminToken, `/wallet-payouts/${p1!.id}/paid`, { utr: 'hdfc 0000-0000-0001' });
    expect(paid.statusCode, paid.body).toBe(200);
    const [done] = await db.select().from(walletPayouts).where(eq(walletPayouts.id, p1!.id));
    expect(done).toMatchObject({ status: 'paid', utr: 'HDFC000000000001' });
    expect(done!.disbursedAt).not.toBeNull();

    // The same reference cannot settle another payout.
    await admin(w.adminToken, `/wallet-payouts/${p2!.id}/disburse`, { bankAccountRef: 'ICICI 998877', reason: 'consumer gave bank details' });
    expect((await admin(w.adminToken, `/wallet-payouts/${p2!.id}/paid`, { utr: 'HDFC000000000001' })).statusCode).toBe(409);
    // A failed transfer goes back to disbursable.
    expect((await admin(w.adminToken, `/wallet-payouts/${p2!.id}/failed`, { reason: 'beneficiary account closed' })).statusCode).toBe(200);
    expect((await admin(w.adminToken, `/wallet-payouts/${p2!.id}/disburse`, { bankAccountRef: 'SBI 55443322', reason: 'second account given' })).statusCode).toBe(200);
  });

  it('after the claim window an unclaimed balance can be escheated, once, with an audit row', async () => {
    const w = await createMoneyWorld(app);
    await setThresholds(BIG);
    await fund(w, 1_000);
    await close(w);
    const [p] = await db.select().from(walletPayouts).where(eq(walletPayouts.consumerId, w.consumerId));
    await db.update(walletPayouts).set({ claimWindowEndsAt: new Date(Date.now() - 1000) }).where(eq(walletPayouts.id, p!.id));
    const res = await admin(w.adminToken, `/wallet-payouts/${p!.id}/escheat`, { reason: 'unclaimed past the window' });
    expect(res.statusCode, res.body).toBe(200);
    expect((await admin(w.adminToken, `/wallet-payouts/${p!.id}/escheat`, { reason: 'unclaimed past the window' })).statusCode).toBe(409);
    const audit = await db.select().from(auditLog).where(and(eq(auditLog.action, 'wallet_payout.escheat'), eq(auditLog.resourceId, p!.id)));
    expect(audit).toHaveLength(1);
    void consumers;
  });
});
