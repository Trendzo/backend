/**
 * Phase 8: the admin store-return desk writes its audit row INSIDE the same transaction as the change it
 * records (the last entry on the audit ratchet's gap list), and a kept held item is invoiced through the outbox
 * in that same transaction instead of by a best-effort call that logged and moved on.
 */
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { auditLog, heldItems, moneyJobs, orderItems, returns } from '@/db/schema/index.js';
import { newId } from '@/shared/ids.js';
import { MoneyJobKind } from '@/shared/jobs/kinds.js';
import { markCollectedAtCounter } from '@/shared/held-items/dispositions.js';
import { auth, createMoneyWorld, drainJobs, makeClosedOrder, retireOutboxBacklog, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
beforeEach(retireOutboxBacklog);

/** A held item: an order the customer received, one item returned and rejected at the counter. */
async function heldItem() {
  const order = await makeClosedOrder(world);
  const [item] = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id)).limit(1);
  const returnId = newId('rtn');
  await db.insert(returns).values({ id: returnId, orderItemId: item!.id, kind: 'standard_return', storeDecision: 'rejected', storeDecidedAt: new Date() });
  const heldId = newId('hld');
  await db.insert(heldItems).values({
    id: heldId, returnId, storeId: world.storeId, consumerId: world.consumerId, status: 'holding',
    holdingWindowExpiresAt: new Date(Date.now() + 86_400_000),
  });
  await db.update(orderItems).set({ outcome: 'store_rejected_held' }).where(eq(orderItems.id, item!.id));
  return { heldId, orderId: order.id, itemId: item!.id };
}
const status = async (heldId: string) => (await db.query.heldItems.findFirst({ where: eq(heldItems.id, heldId) }))!.status;
const auditRows = (heldId: string, action: string) =>
  db.select().from(auditLog).where(and(eq(auditLog.resourceId, heldId), eq(auditLog.action, action)));

describe('admin store-return desk: audit commits with the change', () => {
  it('collect-at-counter resolves the item, queues its invoice and writes the audit row together', async () => {
    const h = await heldItem();
    const res = await app.inject({
      method: 'POST',
      url: `/api/v1/admin/stores/${world.storeId}/held-items/${h.heldId}/collect-at-counter`,
      headers: auth(world.adminToken),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await status(h.heldId)).toBe('resolved');
    expect(await auditRows(h.heldId, 'held_item.collect')).toHaveLength(1);
    const job = await db.query.moneyJobs.findFirst({
      where: and(eq(moneyJobs.kind, MoneyJobKind.HeldItemSupplementaryInvoice), eq(moneyJobs.subjectId, h.heldId)),
    });
    expect(job?.payload).toEqual({ orderId: h.orderId });
    // The outbox, not the request, issues the invoice.
    expect((await drainJobs()).dead).toBe(0);
    expect((await db.query.moneyJobs.findFirst({ where: eq(moneyJobs.id, job!.id) }))?.status).toBe('succeeded');
  });

  it('if the audit step fails, the whole action rolls back: nothing resolved, nothing queued', async () => {
    const h = await heldItem();
    await expect(
      markCollectedAtCounter(db, h.heldId, { type: 'admin', id: world.adminId }, world.storeId, {
        inTx: async () => {
          throw new Error('audit store unavailable');
        },
      }),
    ).rejects.toThrow('audit store unavailable');
    expect(await status(h.heldId)).toBe('holding');
    expect((await db.select().from(orderItems).where(eq(orderItems.id, h.itemId)))[0]?.outcome).toBe('store_rejected_held');
    expect(await db.query.moneyJobs.findFirst({ where: and(eq(moneyJobs.kind, MoneyJobKind.HeldItemSupplementaryInvoice), eq(moneyJobs.subjectId, h.heldId)) })).toBeUndefined();
  });

  it('a second collect finds the item already resolved (409) and queues nothing twice', async () => {
    const h = await heldItem();
    const url = `/api/v1/admin/stores/${world.storeId}/held-items/${h.heldId}/collect-at-counter`;
    expect((await app.inject({ method: 'POST', url, headers: auth(world.adminToken) })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url, headers: auth(world.adminToken) })).statusCode).toBe(409);
    expect(await auditRows(h.heldId, 'held_item.collect')).toHaveLength(1);
  });
});
