/** Payments, expenses and voids: the supplier ledger, the ageing and the drawer always agree. */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId } from '@/shared/ids.js';
import { istDate } from '@/shared/time/ist.js';
import { auth, createMoneyWorld, uniquePhone, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
const today = istDate(new Date());
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app, { posBilling: true });
  await db.update(retailerStores).set({ stateCode: '27' }).where(eq(retailerStores.id, world.storeId));
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

let seq = 0;
const key = () => `payment-test-${++seq}`;

async function call(method: 'GET' | 'POST' | 'PUT', url: string, payload?: object, token = world.retailerToken) {
  const res = await app.inject({ method, url: `/api/v1/retailer${url}`, headers: auth(token), ...(payload && { payload }) });
  return { status: res.statusCode, body: res.body, data: JSON.parse(res.body).data };
}
const ok = async (...args: Parameters<typeof call>) => {
  const res = await call(...args);
  expect(res.status, res.body).toBe(200);
  return res.data;
};

const supplier = (openingBalancePaise = 0) =>
  ok('POST', '/finance/suppliers', { name: `Vendor ${++seq}`, openingBalancePaise });
/** A posted bill of `amount` (an unregistered supplier's, so no tax). */
async function bill(supplierId: string, amount: number, extra: { dueDate?: string } = {}) {
  const draft = await ok('POST', '/finance/purchase-bills', {
    clientKey: key(), supplierId, supplierBillNo: `P-${++seq}`, billDate: today, ...extra,
    lines: [{ expenseCategory: 'supplies', description: 'Hangers', qty: 1, unitCostPaise: amount }],
  });
  return ok('POST', `/finance/purchase-bills/${draft.id}/post`);
}
const pay = (supplierId: string, amountPaise: number, extra: object = {}) =>
  call('POST', '/finance/payments', { supplierId, amountPaise, method: 'upi', paidDate: today, clientKey: key(), ...extra });

const standing = async (supplierId: string) =>
  (await ok('GET', '/finance/payables')).find((p: { supplierId: string }) => p.supplierId === supplierId);
async function ledgerBalance(supplierId: string) {
  const { entries } = await ok('GET', `/finance/suppliers/${supplierId}/ledger`);
  return entries.length ? entries.at(-1).balancePaise : 0;
}
/** Unpaid bills + opening balance − advance = the ledger balance. */
async function expectAgreement(supplierId: string, balance: number) {
  const p = await standing(supplierId);
  expect(p.balancePaise).toBe(balance);
  expect(await ledgerBalance(supplierId)).toBe(balance);
  const unpaid = p.notDuePaise + p.days1to30Paise + p.days31to60Paise + p.days61to90Paise + p.over90Paise;
  expect(unpaid + p.openingPaise - p.advancePaise).toBe(balance);
}

describe('supplier payments', () => {
  it('allocates to bills, keeps the rest as an advance, and agrees with the ledger', async () => {
    const s = await supplier(100_00);
    const a = await bill(s.id, 1000_00);
    await expectAgreement(s.id, 1100_00);
    expect((await pay(s.id, 700_00, { allocations: [{ billId: a.id, amountPaise: 600_00 }] })).status).toBe(200);
    await expectAgreement(s.id, 400_00);
    expect((await standing(s.id)).advancePaise).toBe(100_00);
    const over = await pay(s.id, 500_00, { allocations: [{ billId: a.id, amountPaise: 500_00 }] });
    expect(over.status, over.body).toBe(422);
  });

  it('settles the oldest due bills first when no list is sent, and none when the list is empty', async () => {
    const s = await supplier();
    const dueIn = (days: number) => istDate(new Date(Date.now() + days * 86_400_000));
    // The later-due bill is entered first, so entry order cannot pass for due order.
    const later = await bill(s.id, 100_00, { dueDate: dueIn(30) });
    const sooner = await bill(s.id, 100_00, { dueDate: dueIn(1) });
    const advance = (await ok('POST', '/finance/payments', { supplierId: s.id, amountPaise: 50_00, method: 'upi', paidDate: today, clientKey: key(), allocations: [] })).id;
    const owed = async (id: string) => (await ok('GET', `/finance/purchase-bills/${id}`)).outstandingPaise;
    expect((await standing(s.id)).advancePaise).toBe(50_00);
    expect((await pay(s.id, 80_00)).status).toBe(200);
    expect([await owed(sooner.id), await owed(later.id)]).toEqual([20_00, 100_00]);

    // The advance is then applied the same way, and only once.
    const unused = async () =>
      (await ok('GET', `/finance/payments?supplierId=${s.id}`)).find((p: { id: string }) => p.id === advance).unallocatedPaise;
    expect(await unused()).toBe(50_00);
    await ok('PUT', `/finance/payments/${advance}/allocations`, {});
    await ok('PUT', `/finance/payments/${advance}/allocations`, {});
    expect([await owed(sooner.id), await owed(later.id)]).toEqual([0, 70_00]);
    expect(await unused()).toBe(0);
    await expectAgreement(s.id, 70_00);
  });

  it('never pays a bill twice, however many ask at once', async () => {
    const s = await supplier();
    const a = await bill(s.id, 500_00);
    const results = await Promise.all([1, 2].map(() => pay(s.id, 500_00, { allocations: [{ billId: a.id, amountPaise: 500_00 }] })));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    await expectAgreement(s.id, 0);
  });

  it('owes the bill again after a void, and will not void twice', async () => {
    const s = await supplier();
    const a = await bill(s.id, 300_00);
    const paid = await pay(s.id, 300_00, { allocations: [{ billId: a.id, amountPaise: 300_00 }] });
    await ok('POST', `/finance/payments/${paid.data.id}/void`, { reason: 'wrong supplier' });
    await expectAgreement(s.id, 300_00);
    expect((await call('POST', `/finance/payments/${paid.data.id}/void`, { reason: 'again' })).status).toBe(409);
  });

  it('turns money paid on returned goods into an advance, and records its refund', async () => {
    const s = await supplier();
    const a = await bill(s.id, 800_00);
    await pay(s.id, 800_00, { allocations: [{ billId: a.id, amountPaise: 800_00 }] });
    await ok('POST', `/finance/purchase-bills/${a.id}/returns`, {
      clientKey: key(), returnDate: today, lines: [{ billLineId: a.lines[0].id, qty: 1 }],
    });
    await expectAgreement(s.id, -800_00);
    expect((await pay(s.id, 800_00, { direction: 'in' })).status).toBe(200);
    await expectAgreement(s.id, 0);
  });

  it('takes drawer cash only if it is there, and puts it back on a void', async () => {
    const s = await supplier();
    const drawer = () => call('GET', '/pos/day/movements');
    const cash = { method: 'cash', fromDrawer: true };
    expect((await pay(s.id, 100_00, cash)).status).toBe(409);
    await ok('POST', '/pos/day/movements', { direction: 'in', amountPaise: 250_00, reason: 'float_top_up', clientKey: key() });
    const paid = await pay(s.id, 100_00, cash);
    expect(paid.status, paid.body).toBe(200);
    await ok('POST', `/finance/payments/${paid.data.id}/void`, { reason: 'not handed over' });
    const moves = (await drawer()).data.map((m: { direction: string; amountPaise: number }) => `${m.direction}:${m.amountPaise}`);
    expect(moves).toEqual(['in:25000', 'out:10000', 'in:10000']);
  });
});

describe('advances', () => {
  const allocate = (paymentId: string, allocations: object[]) =>
    call('PUT', `/finance/payments/${paymentId}/allocations`, { allocations });

  it('settles a later bill from money paid ahead, repeatably, and can be taken back off', async () => {
    const s = await supplier();
    const paid = (await pay(s.id, 500_00)).data;
    const a = await bill(s.id, 300_00);
    const list = [{ billId: a.id, amountPaise: 300_00 }];
    for (let i = 0; i < 2; i += 1) expect((await allocate(paid.id, list)).status).toBe(200);
    expect((await ok('GET', `/finance/purchase-bills/${a.id}`)).outstandingPaise).toBe(0);
    await expectAgreement(s.id, -200_00);
    expect((await allocate(paid.id, [])).status).toBe(200);
    expect((await ok('GET', `/finance/purchase-bills/${a.id}`)).outstandingPaise).toBe(300_00);
    await expectAgreement(s.id, -200_00);
  });

  it('does not let an advance be spent after it was handed back', async () => {
    const s = await supplier();
    const paid = (await pay(s.id, 400_00)).data;
    const a = await bill(s.id, 400_00);
    expect((await pay(s.id, 500_00, { direction: 'in' })).status).toBe(409);
    expect((await pay(s.id, 400_00, { direction: 'in' })).status).toBe(200);
    expect((await allocate(paid.id, [{ billId: a.id, amountPaise: 400_00 }])).status).toBe(409);
    expect((await call('POST', `/finance/payments/${paid.id}/void`, { reason: 'refunded already' })).status).toBe(409);
    await expectAgreement(s.id, 400_00);
  });

  it('will not post goods owed to nobody', async () => {
    const draft = await ok('POST', '/finance/purchase-bills', {
      clientKey: key(), billDate: today, lines: [{ expenseCategory: 'supplies', description: 'Tape', qty: 1, unitCostPaise: 100 }],
    });
    expect((await call('POST', `/finance/purchase-bills/${draft.id}/post`)).status).toBe(422);
  });
});

describe('expenses', () => {
  const expense = (body: object = {}, token = world.retailerToken) =>
    call('POST', '/finance/expenses', {
      category: 'utilities', description: 'Power', amountPaise: 50_00, expenseDate: today,
      paid: { method: 'cash', fromDrawer: true }, clientKey: key(), ...body,
    }, token);
  const spent = async () =>
    (await ok('GET', `/finance/expenses/summary?from=${today}&to=${today}`)).find((c: { category: string }) => c.category === 'utilities')
      ?.taxablePaise ?? 0;

  it('posts and pays in one step, once, and is undone by a void', async () => {
    const before = await spent();
    const body = { clientKey: key() };
    const first = await expense(body);
    expect(first.status, first.body).toBe(200);
    expect((await expense(body)).data.id).toBe(first.data.id);
    expect(await spent()).toBe(before + 50_00);
    const theirs = (await ok('GET', '/finance/payments')).find((p: { expenseBillId: string }) => p.expenseBillId === first.data.id);
    const alone = await call('POST', `/finance/payments/${theirs.id}/void`, { reason: 'only the payment' });
    expect(alone.status, alone.body).toBe(409);
    const voided = await ok('POST', `/finance/purchase-bills/${first.data.id}/void`, { reason: 'entered twice' });
    expect(voided.status).toBe('voided');
    expect(await spent()).toBe(before);
    const payments = await ok('GET', '/finance/payments');
    expect(payments.find((p: { expenseBillId: string }) => p.expenseBillId === first.data.id).voidedAt).toBeTruthy();
  });

  it('keeps floor staff to petty cash from the drawer', async () => {
    const id = newId('ret');
    await db.insert(retailerAccounts).values({
      id, storeId: world.storeId, email: `${id}@test.example`, phone: uniquePhone(), passwordHash: 'x', ownerName: 'Floor', subRole: 'staff', status: 'active',
    });
    const staff = signAccessToken({ sub: id, kind: 'retailer', subRole: 'staff' });
    expect((await expense({ paid: { method: 'bank' } }, staff)).status).toBe(403);
    expect((await expense({}, staff)).status).toBe(200);
  });

  it('leaves nothing behind when the drawer cannot pay', async () => {
    const before = await spent();
    const res = await expense({ amountPaise: 9_000_000_00 });
    expect(res.status, res.body).toBe(409);
    expect(await spent()).toBe(before);
  });
});
