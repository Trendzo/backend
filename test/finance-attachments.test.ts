/** Private bill and receipt files: identified by contents, owned by one store, read by signed link. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { retailerAccounts } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { newId } from '@/shared/ids.js';
import { auth, createMoneyWorld, uniquePhone, type MoneyWorld } from './helpers/money-kit.js';

let app: ReturnType<typeof buildApp>;
let world: MoneyWorld;
let other: MoneyWorld;
beforeAll(async () => {
  app = buildApp();
  await app.ready();
  world = await createMoneyWorld(app);
  other = await createMoneyWorld(app);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const PDF = Buffer.from('%PDF-1.4\n%receipt\n');

function upload(token: string, buf: Buffer, mime = 'application/pdf') {
  const boundary = '----vitestfinance';
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="bill"\r\nContent-Type: ${mime}\r\n\r\n`;
  return app.inject({
    method: 'POST',
    url: '/api/v1/retailer/finance/attachments',
    headers: { ...auth(token), 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([Buffer.from(head), buf, Buffer.from(`\r\n--${boundary}--\r\n`)]),
  });
}
const link = (token: string, id: string) =>
  app.inject({ method: 'GET', url: `/api/v1/retailer/finance/attachments/${id}`, headers: auth(token) });

async function staffToken(storeId: string) {
  const id = newId('ret');
  await db.insert(retailerAccounts).values({
    id,
    storeId,
    email: `${id}@test.example`,
    phone: uniquePhone(),
    passwordHash: 'x',
    ownerName: 'Floor',
    subRole: 'staff',
    status: 'active',
  });
  return signAccessToken({ sub: id, kind: 'retailer', subRole: 'staff' });
}

describe('finance attachments', () => {
  it('stores a receipt privately and hands its owner a signed link', async () => {
    const res = await upload(world.retailerToken, PDF);
    expect(res.statusCode, res.body).toBe(200);
    const { id } = JSON.parse(res.body).data;
    const got = await link(world.retailerToken, id);
    expect(got.statusCode, got.body).toBe(200);
    expect(JSON.parse(got.body).data.url).toContain('signed=1');
  });

  it('refuses a file that is not an image or PDF, whatever it claims to be', async () => {
    const res = await upload(world.retailerToken, Buffer.from('<html></html>'), 'application/pdf');
    expect(res.statusCode).toBe(422);
  });

  it('does not show one store\'s file to another', async () => {
    const { id } = JSON.parse((await upload(world.retailerToken, PDF)).body).data;
    expect((await link(other.retailerToken, id)).statusCode).toBe(404);
  });

  it('lets floor staff file a receipt but not read the books', async () => {
    const staff = await staffToken(world.storeId);
    const res = await upload(staff, PDF);
    expect(res.statusCode, res.body).toBe(200);
    expect((await link(staff, JSON.parse(res.body).data.id)).statusCode).toBe(403);
  });
});
