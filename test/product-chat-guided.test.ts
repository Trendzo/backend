import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, count, eq } from 'drizzle-orm';
import { buildApp } from '@/app.js';
import { db, pool } from '@/db/client.js';
import { categories, productChatSessions, productListings, retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { signAccessToken } from '@/shared/auth/jwt.js';
import { IdPrefix, newId } from '@/shared/ids.js';
import { applyTurn } from '@/modules/retailer/product-chat/apply.js';
import { createListing } from '@/modules/retailer/listings/listings.controller.js';
import { CreateListingBody } from '@/modules/retailer/listings/listings.validators.js';
import { EMPTY_HINTS } from '@/modules/retailer/product-chat/types.js';

const exec = promisify(execFile);

let voiceReply: Record<string, unknown> = { text: 'blue kurta 599 rupees', language: 'en', noSpeech: false };

vi.mock('@/shared/ai-text.js', () => ({
  // Stands in for the model. Chat turns are keyed on the retailer's latest message.
  generateStructured: async (req: { label: string; parts: Array<{ text?: string }> }) => {
    if (req.label === 'product_chat_transcribe') return voiceReply;
    if (req.label === 'product_chat_category') {
      // The server sends the numbered leaf list plus what the retailer said.
      const prompt = req.parts.map((p) => p.text ?? '').join('\n');
      if (prompt.includes('Retailer said: salwar')) return { best: null, alternatives: [] };
      const line = prompt.split('\n').find((l) => l.includes('> Zeta Kurta'));
      return { best: line ? Number(line.split('.')[0]) : null, alternatives: [] };
    }
    const text = req.parts.filter((p) => typeof p.text === 'string').at(-1)?.text ?? '';
    const latest = text.split('Latest retailer message:\n').at(-1)!.trim();
    switch (latest) {
      case '(photos only)':
        return { language: 'en', suggestedCategoryTexts: ['Zeta Kurta'], suggestedGender: 'her', suggestedColors: ['Blue', 'Red'] };
      case 'Aanya cotton kurta': return { name: 'Aanya Cotton Kurta' };
      case 'Soft cotton kurta':
        return { description: 'Soft cotton kurta', descriptionLong: 'A soft cotton kurta for everyday wear.' };
      case 'price 999': return { priceRupees: 999 };
      case 'Aanya kurta, Zeta Kurta': return { name: 'Aanya Kurta', categoryText: 'Zeta Kurta' };
      case 'a red kurta and also a blue shirt': return { multipleProducts: true, name: 'Scarlet kurta' };
      case 'red and blue': return { colorNames: ['Red', 'Blue'] };
      case 'S, M': return { sizeNames: ['S', 'M'] };
      case 'name it Gulabo kurta': return { name: 'Gulabo Kurta' };
      case 'nahi': return { intent: 'skip' };
      case 'kurti please': return { categoryText: 'kurti' };
      case 'salwar suit please': return { categoryText: 'salwar suit' };
      default: return {};
    }
  },
}));
// The photo reader: tests choose what it "saw". null = the photos could not be read.
let seen: Record<string, unknown> | null = null;
vi.mock('@/modules/retailer/product-chat/analyze.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/modules/retailer/product-chat/analyze.js')>();
  return {
    ...real,
    analyzePhotos: async ({ urls }: { urls: string[] }) =>
      seen ? { analysis: real.PhotoAnalysis.parse(seen), urls: urls.slice(0, 8) } : null,
  };
});
vi.mock('@/shared/ai-catalog/product-copy.js', () => ({ generateProductCopy: async () => null }));

const app = buildApp();
const base = '/api/v1/retailer/product-chat/sessions';
let token: string;
let retailerId: string;
let storeId: string;
let kurtaId: string;
const headers = () => ({ authorization: `Bearer ${token}` });
const data = (response: { body: string }) => JSON.parse(response.body).data;
const photo = 'https://memory.test/guided-photo.jpg';

const newSession = async () => data(await app.inject({ method: 'POST', url: base, headers: headers() })).id as string;
const send = (id: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: `${base}/${id}/messages`, headers: headers(), payload });
const tap = (id: string, label: string, action: Record<string, unknown>) => send(id, { text: label, action });
const lastReply = (view: { messages: Array<{ role: string; text: string }> }) => view.messages.at(-1)!.text;

beforeAll(async () => {
  await app.ready();
  retailerId = newId(IdPrefix.Retailer);
  storeId = newId(IdPrefix.Store);
  await db.insert(retailerStores).values({
    verifiedAt: new Date(),
    id: storeId, legalEntityId: retailerId, legalName: 'Guided Store', gstin: '27AAFCK1234M1Z5',
    address: '1 Rd, Mumbai, MH', stateCode: 'MH', lat: 19.06, lng: 72.83, status: 'active', platformFeeBp: 200,
  });
  await db.insert(retailerAccounts).values({
    id: retailerId, storeId, email: `guided+${retailerId}@test.local`, passwordHash: 'x'.repeat(20),
    legalName: 'Owner', phone: `+9194${Math.floor(10000000 + Math.random() * 89999999)}`,
  });
  token = signAccessToken({ sub: retailerId, kind: 'retailer', subRole: 'owner' });
  kurtaId = newId(IdPrefix.Category);
  await db.insert(categories).values({ id: kurtaId, slug: `zeta-${kurtaId.slice(-6)}`, label: 'Zeta Kurta', gender: 'her' });
});

afterAll(async () => { await app.close(); await pool.end(); });

describe('guided product chat', () => {
  it('walks one product from photos to published, asking one question at a time', async () => {
    const id = await newSession();
    const fresh = data(await app.inject({ method: 'GET', url: `${base}/${id}`, headers: headers() }));
    expect(fresh.prompt).toMatchObject({ field: 'photos', kind: 'photos' });
    expect(fresh.messages).toHaveLength(1); // the first question, so the chips have something above them
    expect(fresh.messages[0].role).toBe('assistant');
    expect(fresh.prompt.progress).toEqual({ done: 0, total: 6 });

    // Photos arrive: the model's photo suggestions become chips, nothing is saved from them.
    let view = data(await send(id, { imageUrls: [photo] }));
    expect(view.prompt.field).toBe('category');
    expect(view.prompt.chips.map((c: { label: string }) => c.label)).toContain('Zeta Kurta');
    expect(view.prompt.browse).toBe('category');
    const listingId = view.listingId as string;
    expect((await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) }))?.categoryId).toBeNull();

    // Tapping the suggested category saves it and, because it is a women-only category, the gender too.
    view = data(await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId }));
    expect(view.prompt.field).toBe('name');
    const afterCategory = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
    expect(afterCategory).toMatchObject({ categoryId: kurtaId, gender: 'her' });
    expect(view.prompt.chips.map((c: { label: string }) => c.label)).toContain('Draft it from my photo');

    // Free text answers the open question; a retailer-written description needs no confirm step.
    view = data(await send(id, { text: 'Aanya cotton kurta' }));
    expect(view.prompt.field).toBe('description');
    view = data(await send(id, { text: 'Soft cotton kurta' }));
    // No "structure" question: the variant builder opens straight away (no colours picked = one product).
    expect(view.prompt).toMatchObject({ field: 'variantGrid', kind: 'variantGrid' });
    expect(view.draft.missing.map((m: { id: string }) => m.id)).toContain('variantGrid');
    view = data(await send(id, { text: 'price 999' }));
    expect(view.prompt.field).toBe('variantGrid'); // stock is still unknown
    expect(lastReply(view)).toMatch(/price ₹999/);
    view = data(await tap(id, '10', { type: 'answer', field: 'stock', value: 10 }));
    expect(view.prompt.field).toBe('policy');
    view = data(await tap(id, 'Returns allowed', { type: 'answer', field: 'policy', value: 'return' }));
    // Optional details are never asked one by one: required done goes straight to review.
    expect(view.prompt).toMatchObject({ field: 'review', canSkipAll: false });
    expect(view.readiness.canPublish).toBe(true);
    expect(view.draft.missing.filter((m: { optional: boolean }) => !m.optional)).toEqual([]);

    const publish = await app.inject({ method: 'POST', url: `${base}/${id}/publish`, headers: headers() });
    expect(publish.statusCode).toBe(200);
    expect(data(publish)).toMatchObject({ isPublished: true, live: true, prompt: { kind: 'live' } });
    const live = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
    expect(live?.status).toBe('active');
    const [session] = await db.select().from(productChatSessions).where(eq(productChatSessions.id, id));
    expect(session?.publishedAt).not.toBeNull();
  });

  it('saves a multi-colour product from one variants submit, with a price and stock per cell', async () => {
    const id = await newSession();
    await send(id, { imageUrls: [photo] });
    await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId });
    await send(id, { text: 'Aanya cotton kurta' });
    let view = data(await send(id, { text: 'Soft cotton kurta' }));
    expect(view.prompt).toMatchObject({ field: 'variantGrid', kind: 'variantGrid' });
    expect(view.prompt.grid.galleryUrls).toEqual([photo]);

    const rows = ['Blue', 'Red'].flatMap((color) => ['S', 'M', 'XL'].map((size) => ({
      color, size, priceRupees: size === 'XL' ? 899 : 799, stock: color === 'Blue' ? 4 : 6,
    })));
    view = data(await tap(id, 'Save', {
      type: 'variants', colors: [{ name: 'Blue', hex: '#0000FF', imageUrls: [photo] }, { name: 'Red' }], rows,
    }));
    expect(view.prompt.field).toBe('policy');
    let listing = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
    expect(listing.variantMode).toBe('color_size');
    expect(listing.variants).toHaveLength(6);
    const xl = listing.variants.filter((v: { attributes: { size?: string } }) => v.attributes.size === 'XL');
    expect(xl.map((v: { pricePaise: number }) => v.pricePaise)).toEqual([89900, 89900]);
    expect(listing.variants.filter((v: { pricePaise: number }) => v.pricePaise === 79900)).toHaveLength(4);
    expect(view.draft.colors.map((c: { name: string }) => c.name).sort()).toEqual(['Blue', 'Red']);

    // Reopen from the draft card, drop Red and XL, add Green: the product follows exactly that set.
    view = data(await tap(id, 'Colours & sizes', { type: 'edit', field: 'colors' }));
    expect(view.prompt).toMatchObject({ field: 'variantGrid', kind: 'variantGrid' });
    expect(view.prompt.grid.cells).toHaveLength(6);
    const next = ['Blue', 'Green'].flatMap((color) => ['S', 'M'].map((size) => ({ color, size, priceRupees: 750, stock: 2 })));
    view = data(await tap(id, 'Save', { type: 'variants', colors: [{ name: 'Blue' }, { name: 'Green' }], rows: next }));
    listing = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
    expect(listing.variants).toHaveLength(4);
    expect(listing.variants.every((v: { pricePaise: number }) => v.pricePaise === 75000)).toBe(true);
    expect(view.draft.colors.map((c: { name: string }) => c.name).sort()).toEqual(['Blue', 'Green']);
  });

  it('treats a variants submit with no colours and no size as a single product', async () => {
    const id = await newSession();
    await send(id, { imageUrls: [photo] });
    await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId });
    await send(id, { text: 'Aanya cotton kurta' });
    await send(id, { text: 'Soft cotton kurta' });
    const view = data(await tap(id, 'Save', {
      type: 'variants', colors: [], rows: [{ color: '', size: '', priceRupees: 999, stock: 7 }],
    }));
    expect(view.prompt.field).toBe('policy');
    const listing = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
    expect(listing.variantMode).toBe('single');
    expect(listing.variants.map((v: { pricePaise: number; stock: number }) => [v.pricePaise, v.stock])).toEqual([[99900, 7]]);
  });

  it('saves sizes without colours', async () => {
    const id = await newSession();
    await send(id, { imageUrls: [photo] });
    await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId });
    await send(id, { text: 'Aanya cotton kurta' });
    await send(id, { text: 'Soft cotton kurta' });
    const view = data(await tap(id, 'Save', {
      type: 'variants', colors: [],
      rows: [{ color: '', size: 'S', priceRupees: 500, stock: 2 }, { color: '', size: 'M', priceRupees: 550, stock: 3 }],
    }));
    expect(view.prompt.field).toBe('policy');
    const listing = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
    expect(listing.variants.map((v: { pricePaise: number }) => v.pricePaise).sort()).toEqual([50000, 55000]);
  });

  it('keeps the chat open after publish: edits are staged, then applied or discarded', async () => {
    const id = await newSession();
    await send(id, { imageUrls: [photo] });
    await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId });
    await send(id, { text: 'Aanya cotton kurta' });
    await send(id, { text: 'Soft cotton kurta' });
    await tap(id, 'Save', { type: 'variants', colors: [], rows: [{ color: '', size: '', priceRupees: 999, stock: 10 }] });
    await tap(id, 'Returns allowed', { type: 'answer', field: 'policy', value: 'return' });
    const publish = await app.inject({ method: 'POST', url: `${base}/${id}/publish`, headers: headers() });
    expect(publish.statusCode).toBe(200);
    const listingId = data(publish).listingId;

    // Stage a price change: the live listing is untouched until the retailer confirms.
    let view = data(await tap(id, 'Price & stock', { type: 'edit', field: 'price' }));
    expect(view.prompt.field).toBe('variantGrid');
    view = data(await send(id, { text: 'name it Gulabo kurta' }));
    expect(view.pending.count).toBe(1);
    expect(lastReply(view)).toMatch(/Gulabo Kurta/);
    let listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
    expect(listing?.name).toBe('Aanya Cotton Kurta');

    const discard = data(await app.inject({ method: 'POST', url: `${base}/${id}/changes/discard`, headers: headers() }));
    expect(discard.pending).toBeNull();

    await send(id, { text: 'name it Gulabo kurta' });
    const applied = data(await app.inject({ method: 'POST', url: `${base}/${id}/changes/apply`, headers: headers() }));
    expect(applied.pending).toBeNull();
    expect(applied.live).toBe(true);
    listing = await db.query.productListings.findFirst({ where: eq(productListings.id, listingId) });
    expect(listing).toMatchObject({ name: 'Gulabo Kurta', status: 'active' });

    const none = await app.inject({ method: 'POST', url: `${base}/${id}/changes/apply`, headers: headers() });
    expect(none.statusCode).toBe(409);
  });

  it('reads colour variants from the photos, fills the draft, and asks only what a photo cannot show', async () => {
    const urls = ['https://memory.test/p0.jpg', 'https://memory.test/p1.jpg', 'https://memory.test/p2.jpg', 'https://memory.test/p3.jpg'];
    seen = {
      grouping: 'color_variants', confidence: 0.93,
      images: [
        { index: 0, group: 0, colorName: 'Mustard', colorHex: '#D9A93A', view: 'flat', heroScore: 4 },
        { index: 1, group: 0, colorName: 'Mustard', view: 'front', heroScore: 9 },
        { index: 2, group: 1, colorName: 'Navy', colorHex: '#24324F', view: 'front', heroScore: 8 },
        { index: 3, group: 1, colorName: 'Navy', view: 'back', heroScore: 5 },
      ],
      name: 'Aanya Cotton Kurta', description: 'Soft cotton kurta', descriptionLong: 'A soft cotton kurta for everyday wear.',
      categoryText: 'Zeta Kurta', gender: 'her', occasion: ['casual'],
    };
    try {
      const id = await newSession();
      let view = data(await send(id, { imageUrls: urls }));
      expect(view.prompt).toMatchObject({ field: 'detected', kind: 'detected' });
      expect(view.prompt.chips.map((c: { label: string }) => c.label)).toEqual(['Looks good', 'Not 2 colours']);
      expect(view.prompt.detected.colors.map((c: { name: string; heroUrl: string }) => [c.name, c.heroUrl])).toEqual([
        ['Mustard', urls[1]], ['Navy', urls[2]],
      ]);
      const names = view.prompt.detected.rows.map((r: { key: string; ai: boolean }) => [r.key, r.ai]);
      expect(names).toEqual(expect.arrayContaining([['name', true], ['category', true], ['gender', true]]));
      expect(view.draft.heroUrl).toBe(urls[1]); // the best front photo leads the gallery
      expect(view.draft.aiFilled).toEqual(expect.arrayContaining(['name', 'category', 'colors']));

      const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
      expect(listing).toMatchObject({ name: 'Aanya Cotton Kurta', categoryId: kurtaId, gender: 'her', variantMode: 'color_size' });

      // One tap accepts everything; what is left is exactly what a photo cannot show.
      seen = null;
      view = data(await tap(id, 'Looks good', { type: 'answer', field: 'detected', value: 'ok' }));
      expect(view.prompt).toMatchObject({ field: 'variantGrid', kind: 'variantGrid' });
      expect(view.prompt.grid.colors.map((c: { name: string }) => c.name)).toEqual(['Mustard', 'Navy']);
      view = data(await tap(id, 'Save', {
        type: 'grid', sizes: ['S', 'M', 'L'], priceRupees: 899, stock: 10,
      }));
      expect(view.prompt.field).toBe('policy');
      const saved = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
      expect(saved.variants).toHaveLength(6); // 2 colours x 3 sizes
      const mustard = saved.variants.filter((v: { imageUrls: string[] }) => v.imageUrls[0] === urls[1]);
      expect(mustard).toHaveLength(3); // each colour keeps its own hero photo
    } finally { seen = null; }
  });

  it('collapses detected colours when the retailer says it is one colour', async () => {
    seen = {
      grouping: 'color_variants', confidence: 0.9,
      images: [
        { index: 0, group: 0, colorName: 'Blue', heroScore: 8 }, { index: 1, group: 1, colorName: 'Navy', heroScore: 7 },
      ],
      name: 'Plain Kurta', description: 'A plain kurta', descriptionLong: 'A plain kurta.', categoryText: 'Zeta Kurta', gender: 'her',
    };
    try {
      const id = await newSession();
      let view = data(await send(id, { imageUrls: ['https://memory.test/q0.jpg', 'https://memory.test/q1.jpg'] }));
      expect(view.prompt.chips.map((c: { label: string }) => c.label)).toContain('Not 2 colours');
      seen = null;
      view = data(await tap(id, 'Not 2 colours', { type: 'answer', field: 'detected', value: 'single' }));
      expect(view.prompt.field).toBe('variantGrid');
      expect(view.prompt.grid.colors).toEqual([]);
      const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
      expect(listing?.variantMode).toBe('single');
    } finally { seen = null; }
  });

  it('takes details first and photos last, matching late photos to the colours already named', async () => {
    const id = await newSession();
    let view = data(await send(id, { text: 'Aanya kurta, Zeta Kurta' }));
    expect(view.prompt.field).toBe('description'); // no photos yet, and no panic: the next gap is asked
    view = data(await send(id, { text: 'Soft cotton kurta' }));
    view = data(await send(id, { text: 'red and blue' }));
    view = data(await send(id, { text: 'S, M' }));
    expect(view.draft.photoCount).toBe(0);
    expect(view.draft.missing.map((m: { id: string }) => m.id)).toContain('photos');

    seen = {
      grouping: 'color_variants', confidence: 0.9,
      images: [
        { index: 0, group: 0, colorName: 'red', heroScore: 8 }, { index: 1, group: 1, colorName: 'Blue', heroScore: 8 },
      ],
      name: 'Something Else', description: 'Other', descriptionLong: 'Other.', categoryText: 'Zeta Kurta', gender: 'her',
    };
    const red = 'https://memory.test/late-red.jpg';
    const blue = 'https://memory.test/late-blue.jpg';
    try {
      view = data(await send(id, { imageUrls: [red, blue] }));
      const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
      expect(listing?.name).toBe('Aanya Kurta'); // what the retailer wrote is never overwritten
      expect(listing?.galleryUrls).toEqual(expect.arrayContaining([red, blue]));
      const colors = (listing?.draftVariantData as { colors: Array<{ name: string; sizes: Array<{ imageUrls: string[] }> }> }).colors;
      expect(colors.find((c) => c.name.toLowerCase() === 'red')?.sizes.every((s) => s.imageUrls.includes(red))).toBe(true);
      expect(colors.find((c) => c.name.toLowerCase() === 'blue')?.sizes.every((s) => s.imageUrls.includes(blue))).toBe(true);
      expect(view.draft.missing.map((m: { id: string }) => m.id)).not.toContain('photos');
    } finally { seen = null; }
  });

  it('keeps a price given before the photos and only mentions colours the photos show', async () => {
    const id = await newSession();
    await send(id, { text: 'Aanya kurta, Zeta Kurta' });
    await tap(id, 'One colour and size', { type: 'answer', field: 'structure', value: 'single' });
    await send(id, { text: 'price 999' });
    seen = {
      grouping: 'color_variants', confidence: 0.9,
      images: [{ index: 0, group: 0, colorName: 'Blue', heroScore: 8 }, { index: 1, group: 1, colorName: 'Red', heroScore: 8 }],
      name: 'Other', description: 'Other', descriptionLong: 'Other.', categoryText: 'Zeta Kurta', gender: 'her',
    };
    try {
      const view = data(await send(id, { imageUrls: ['https://memory.test/p0.jpg', 'https://memory.test/p1.jpg'] }));
      const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
      expect(listing?.variantMode).toBe('single');
      const saved = data(await app.inject({ method: 'GET', url: `/api/v1/retailer/listings/${view.listingId}`, headers: headers() }));
      expect(saved.variants[0].pricePaise ?? saved.variants[0].price).toBeTruthy();
      expect(lastReply(view)).toMatch(/2 colours in your photos/i);
      expect(view.draft.aiFilled).not.toContain('colors');
    } finally { seen = null; }
  });

  it('keeps the first product and says so when the photos show different products', async () => {
    seen = {
      grouping: 'different_products', confidence: 0.9,
      images: [{ index: 0, group: 0, heroScore: 8 }, { index: 1, group: 1 }],
      name: 'Shirt', description: 'A shirt', descriptionLong: 'A shirt.', categoryText: 'Zeta Kurta', gender: 'her',
    };
    try {
      const id = await newSession();
      const view = data(await send(id, { imageUrls: ['https://memory.test/r0.jpg', 'https://memory.test/r1.jpg'] }));
      const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
      expect(listing?.galleryUrls).toEqual(['https://memory.test/r0.jpg']);
      expect(lastReply(view)).toMatch(/different product/i);
      expect(view.prompt.detected.leftoverUrls).toEqual(['https://memory.test/r1.jpg']);
      const list = data(await app.inject({ method: 'GET', url: base, headers: headers() }));
      expect(list.find((x: { id: string }) => x.id === id).summary).toMatchObject({ name: 'Shirt' });
    } finally { seen = null; }
  });

  it('lets the retailer volunteer a category in words and resolves it on the server', async () => {
    const id = await newSession();
    const view = data(await send(id, { text: 'Aanya kurta, Zeta Kurta' }));
    const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
    expect(listing).toMatchObject({ name: 'Aanya Kurta', categoryId: kurtaId, gender: 'her' });
    expect(view.prompt.field).toBe('description'); // details first is fine: photos are asked last
  });

  it('files a loosely named category with the model pick, and refuses to guess when nothing fits', async () => {
    const id = await newSession();
    let view = data(await send(id, { text: 'kurti please' }));
    const picked = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
    expect(picked?.categoryId).toBe(kurtaId);

    const other = await newSession();
    view = data(await send(other, { text: 'salwar suit please' }));
    expect(lastReply(view)).toMatch(/could not find a category for "salwar suit"/i);
    const none = view.listingId
      ? await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) }) : null;
    expect(none?.categoryId ?? null).toBeNull();
    expect(view.prompt.field).toBe('photos'); // nothing was saved, so there is still no draft
  });

  it('reopens a settled field when asked to edit it, then applies the next message to it', async () => {
    const id = await newSession();
    await send(id, { imageUrls: [photo] });
    await tap(id, 'Zeta Kurta', { type: 'answer', field: 'category', value: kurtaId });
    await send(id, { text: 'Aanya cotton kurta' });
    await send(id, { text: 'Soft cotton kurta' });
    let view = data(await tap(id, 'Change name', { type: 'edit', field: 'name' }));
    expect(view.prompt).toMatchObject({ field: 'name', kind: 'text' });
    expect(lastReply(view)).toMatch(/new product name/i);
    view = data(await send(id, { text: 'name it Gulabo kurta' }));
    const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
    expect(listing?.name).toBe('Gulabo Kurta');
    expect(view.prompt.field).not.toBe('name');
  });

  it('refuses to skip a step that is needed to publish', async () => {
    const id = await newSession();
    const view = data(await tap(id, 'Skip', { type: 'skip', field: 'price' }));
    expect(view.prompt.field).toBe('photos');
    expect(lastReply(view)).toMatch(/cannot be skipped/i);
  });

  it('saves the first product when a message describes several, and says so', async () => {
    const id = await newSession();
    const view = data(await send(id, { text: 'a red kurta and also a blue shirt' }));
    expect(view.listingId).toBeTruthy();
    const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, view.listingId) });
    expect(listing?.name).toBe('Scarlet kurta');
    expect(lastReply(view)).toMatch(/more than one product/i);
  });

  it('refuses client-supplied actions that do not fit the draft', async () => {
    const id = await newSession();
    const bogusCategory = data(await tap(id, 'x', { type: 'answer', field: 'category', value: 'cat_does_not_exist' }));
    expect(lastReply(bogusCategory)).toMatch(/could not find that category/i);
    const negativePrice = data(await tap(id, '-5', { type: 'answer', field: 'price', value: -5 }));
    expect(lastReply(negativePrice)).toMatch(/more than zero/i);
    const wrongType = await tap(id, 'x', { type: 'answer', field: 'stock', value: 'lots' });
    expect([200, 422]).toContain(wrongType.statusCode);
    if (wrongType.statusCode === 200) expect(lastReply(data(wrongType))).toMatch(/whole number|could not/i);
    const unknownField = await tap(id, 'x', { type: 'answer', field: 'passwordHash', value: 'x' });
    expect(unknownField.statusCode).toBe(422);
    const listings = await db.query.productListings.findMany({ where: eq(productListings.storeId, storeId) });
    expect(listings.some((l) => l.categoryId === 'cat_does_not_exist')).toBe(false);
  });

  it('rejects photo URLs that are not on our media host', async () => {
    const id = await newSession();
    const countDrafts = async () => (await db.select({ n: count() }).from(productListings)
      .where(eq(productListings.storeId, storeId)))[0]!.n;
    const before = await countDrafts();
    const bad = await send(id, { imageUrls: ['http://169.254.169.254/latest/meta-data/'] });
    expect(bad.statusCode).toBe(422);
    const other = await send(id, { imageUrls: ['https://example.com/a.jpg'] });
    expect(other.statusCode).toBe(422);
    expect(await countDrafts()).toBe(before);
  });
});

describe('turn safety', () => {
  const sessionRow = async () => {
    const [row] = await db.insert(productChatSessions).values({ id: newId('pcs'), retailerId, storeId }).returning();
    return row!;
  };
  const auth = () => ({ sub: retailerId, kind: 'retailer' as const, subRole: 'owner' });
  const guide = () => ({ skipped: [], confirmed: [], focus: null, language: 'en' as const, hints: { ...EMPTY_HINTS } });

  it('an aborted turn writes nothing', async () => {
    const session = await sessionRow();
    const controller = new AbortController();
    controller.abort();
    await expect(applyTurn({
      auth: auth() as never, sessionId: session.id, listingId: null, mockupJobId: null, guide: guide(), currentField: 'photos',
      message: '', imageUrls: [photo], action: null, understood: { name: 'Should not exist' }, signal: controller.signal,
    })).rejects.toThrow();
    const [{ n }] = await db.select({ n: count() }).from(productListings).where(eq(productListings.name, 'Should not exist'));
    expect(n).toBe(0);
  });

  it('creating a draft and linking it to the chat is one transaction', async () => {
    const session = await sessionRow();
    const before = await db.select({ n: count() }).from(productListings).where(eq(productListings.storeId, storeId));
    await expect(createListing({
      auth: auth() as never, body: CreateListingBody.parse({ name: 'Atomic', galleryUrls: [photo] }),
      inTx: async () => { throw new Error('link failed'); },
    })).rejects.toThrow('link failed');
    const after = await db.select({ n: count() }).from(productListings).where(eq(productListings.storeId, storeId));
    expect(after[0]!.n).toBe(before[0]!.n);

    // And a real turn links the draft in the same transaction it is created in.
    const result = await applyTurn({
      auth: auth() as never, sessionId: session.id, listingId: null, mockupJobId: null, guide: guide(), currentField: 'photos',
      message: '', imageUrls: [photo], action: null, understood: {}, signal: new AbortController().signal,
    });
    const [row] = await db.select().from(productChatSessions).where(eq(productChatSessions.id, session.id));
    expect(row?.listingId).toBe(result.listingId);
  });

  it('two simultaneous messages on one chat: one runs, one is told to wait, one draft exists', async () => {
    const id = await newSession();
    const [a, b] = await Promise.all([send(id, { text: 'Aanya cotton kurta' }), send(id, { text: 'Soft cotton kurta' })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const [row] = await db.select().from(productChatSessions).where(eq(productChatSessions.id, id));
    expect(row?.turnLockedUntil).toBeNull();
    const view = data(await app.inject({ method: 'GET', url: `${base}/${id}`, headers: headers() }));
    expect(view.listingId).toBeTruthy();
  });

  it('a second turn sees the draft the first turn created (no duplicate drafts)', async () => {
    const id = await newSession();
    const first = data(await send(id, { text: 'Aanya cotton kurta' }));
    const second = data(await send(id, { text: 'Soft cotton kurta' }));
    expect(second.listingId).toBe(first.listingId);
    const listing = await db.query.productListings.findFirst({ where: eq(productListings.id, second.listingId) });
    expect(listing).toMatchObject({ name: 'Aanya Cotton Kurta', description: 'Soft cotton kurta' });
  });
});

describe('voice notes', () => {
  const multipart = (file: Buffer, filename: string, mime: string) => {
    const boundary = '----voiceboundary';
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
    return { payload: Buffer.concat([head, file, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
  };
  const post = async (id: string, file: Buffer, filename: string, mime: string) => {
    const { payload, contentType } = multipart(file, filename, mime);
    return app.inject({ method: 'POST', url: `${base}/${id}/transcribe`, payload,
      headers: { ...headers(), 'content-type': contentType } });
  };
  const synth = async (extension: string, seconds: number, codecArgs: string[]) => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-test-'));
    const out = join(dir, `clip.${extension}`);
    try {
      await exec(ffmpegPath as string, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, ...codecArgs, '-y', out]);
      return await readFile(out);
    } finally { await rm(dir, { recursive: true, force: true }); }
  };

  it('transcribes an AAC (Android) recording into editable text', async () => {
    const id = await newSession();
    voiceReply = { text: ' blue kurta 599 rupees ', language: 'hinglish', noSpeech: false };
    const aac = await synth('aac', 2, ['-c:a', 'aac']);
    const response = await post(id, aac, 'voice.aac', 'audio/aac');
    expect(response.statusCode).toBe(200);
    expect(data(response)).toEqual({ text: 'blue kurta 599 rupees', language: 'hinglish' });
  });

  it('transcribes an M4A (iOS) recording', async () => {
    const id = await newSession();
    voiceReply = { text: 'red kurta', language: 'en', noSpeech: false };
    const m4a = await synth('m4a', 2, ['-c:a', 'aac']);
    const response = await post(id, m4a, 'voice.m4a', 'audio/mp4');
    expect(response.statusCode).toBe(200);
    expect(data(response).text).toBe('red kurta');
  });

  it('reports silence, short clips and non-audio files with clear messages', async () => {
    const id = await newSession();
    voiceReply = { text: '', language: 'other', noSpeech: true };
    const silent = await post(id, await synth('aac', 2, ['-c:a', 'aac']), 'voice.aac', 'audio/aac');
    expect(silent.statusCode).toBe(422);
    expect(JSON.parse(silent.body).error.message).toMatch(/could not hear/i);

    const tiny = await post(id, await synth('aac', 0.2, ['-c:a', 'aac']), 'voice.aac', 'audio/aac');
    expect(tiny.statusCode).toBe(422);
    expect(JSON.parse(tiny.body).error.message).toMatch(/too short/i);

    const notAudio = await post(id, Buffer.from('this is not audio at all'), 'voice.aac', 'audio/aac');
    expect(notAudio.statusCode).toBe(422);
    expect(JSON.parse(notAudio.body).error.message).toMatch(/not a voice recording/i);
    // A text playlist must never reach ffmpeg's format auto-detection, whatever the client declares.
    const playlist = await post(id, Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/hosts\n'), 'voice.aac', 'audio/aac');
    expect(playlist.statusCode).toBe(422);
    expect(JSON.parse(playlist.body).error.message).toMatch(/not a voice recording/i);
  });

  it('rejects a recording for a chat that belongs to someone else', async () => {
    const id = await newSession();
    const otherRetailer = newId(IdPrefix.Retailer);
    const otherStore = newId(IdPrefix.Store);
    await db.insert(retailerStores).values({
      verifiedAt: new Date(),
      id: otherStore, legalEntityId: otherRetailer, legalName: 'Other Store', gstin: '27AAFCK1234M1Z5',
      address: '1 Rd, Mumbai, MH', stateCode: 'MH', lat: 19.06, lng: 72.83, status: 'active', platformFeeBp: 200,
    });
    await db.insert(retailerAccounts).values({
      id: otherRetailer, storeId: otherStore, email: `other+${otherRetailer}@test.local`, passwordHash: 'x'.repeat(20),
      legalName: 'Owner', phone: `+9194${Math.floor(10000000 + Math.random() * 89999999)}`,
    });
    const otherToken = signAccessToken({ sub: otherRetailer, kind: 'retailer', subRole: 'owner' });
    const { payload, contentType } = multipart(await synth('aac', 2, ['-c:a', 'aac']), 'voice.aac', 'audio/aac');
    const response = await app.inject({ method: 'POST', url: `${base}/${id}/transcribe`, payload,
      headers: { authorization: `Bearer ${otherToken}`, 'content-type': contentType } });
    expect(response.statusCode).toBe(404);
  });
});
