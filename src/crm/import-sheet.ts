import { readFileSync } from 'node:fs';
import { env } from '@/config/env.js';
import { closeCrmDb, crm } from './db/client.js';
import type { CrmPhone, CrmRetailer } from './db/types.js';
import { type CrmStepKey } from './domain.js';
import { mergePhones, normalisePhone } from './modules/retailers/phones.js';
import { CrmIdPrefix, crmId, forkLead, logActivity, nowIso, recalcStatus, type CrmActor } from './store.js';

/**
 * Load the Indore store research list (src/crm/data/indore-stores.json, exported from the
 * "Indore fashion retailers on Instagram" sheet and geocoded) into the CRM as SHARED POOL leads:
 * visible to every sales user, owned by nobody. A rep gets their own private copy the first time
 * they log anything on a store, so each rep's visits, status, numbers and notes stay separate.
 *
 * SAFE BY DEFAULT: without `--apply` it only prints what it would do. It writes to whatever
 * CRM_MONGODB_URI / CRM_MONGODB_DB point at, so read the "target" line before adding `--apply`.
 *
 *   npm run crm:import-sheet                                   # dry run
 *   npm run crm:import-sheet -- --apply                        # write the shared pool
 *   npm run crm:import-sheet -- --apply --visited-by 9XXXXXXXXX
 *       also gives that sales user a private copy of the already-visited store, with its visit,
 *       follow-up, notes and numbers (the sheet's "Visited" tab)
 *   ... --refresh   re-apply research fields (coords, links, counts) to pool rows that exist
 *
 * Re-running is safe: a pool lead already present (same Instagram handle, else same store name)
 * is left untouched unless `--refresh`, which only touches research fields. Reps' own copies,
 * progress, notes and numbers are never modified.
 */

type SheetStore = {
  storeName: string;
  group: string;
  instagram: string | null;
  mapsUrl: string | null;
  googlePhone: string | null;
  rating: number | null;
  forWho: string | null;
  segment: string | null;
  whatSells: string | null;
  area: string | null;
  googleAddress: string | null;
  followers: number | null;
  posts: number | null;
  postingStatus: string | null;
  notes: string | null;
  lat: number | null;
  lng: number | null;
  locationBasis: CrmRetailer['locationBasis'];
};
type SheetVisited = {
  storeName: string;
  contact: string | null;
  phone: string | null;
  instagram: string | null;
  interest: string | null;
  visitedOn: string;
  followUp: string;
  notes: string | null;
  address: string | null;
  lat: number;
  lng: number;
  locationBasis: CrmRetailer['locationBasis'];
};

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}
const APPLY = process.argv.includes('--apply');
const REFRESH = process.argv.includes('--refresh');

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Indian mobile → 10 digits, else null (landlines stay in `phones` only). */
function asMobile(raw: string | null): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

function researchFields(s: SheetStore): Partial<CrmRetailer> {
  return {
    lat: s.lat,
    lng: s.lng,
    locationBasis: s.locationBasis ?? null,
    instagram: s.instagram,
    mapsUrl: s.mapsUrl,
    googleAddress: s.googleAddress,
    rating: s.rating,
    followers: s.followers,
    posts: s.posts,
    forWho: s.forWho,
    group: s.group,
    segment: s.segment,
    whatSells: s.whatSells,
    postingStatus: s.postingStatus,
  };
}

async function main() {
  const visitedBy = arg('--visited-by');
  if (!env.CRM_MONGODB_URI) {
    console.error('CRM_MONGODB_URI is not set');
    process.exit(1);
  }
  const file = arg('--file') ?? new URL('./data/indore-stores.json', import.meta.url);
  const data = JSON.parse(readFileSync(file, 'utf8')) as { stores: SheetStore[]; visited: SheetVisited[] };

  const host = /@([^/?]+)/.exec(env.CRM_MONGODB_URI)?.[1] ?? 'unknown host';
  console.log(`target : ${host} / ${env.CRM_MONGODB_DB}`);
  console.log(`mode   : ${APPLY ? 'APPLY (writes)' : 'dry run (no writes)'}${REFRESH ? ' + refresh' : ''}`);

  const retailers = await crm.retailers();
  let owner: { _id: string; name: string } | null = null;
  if (visitedBy) {
    owner = await (await crm.users()).findOne({ phone: visitedBy, active: true });
    if (!owner) {
      console.error(`No active CRM user with phone ${visitedBy}`);
      process.exit(1);
    }
    console.log(`visited: copy with history goes to ${owner.name}`);
  } else if (data.visited.length) {
    console.log('visited: no --visited-by, so visited stores are imported as plain shared leads (no history)');
  }

  // Only pool rows count as "already imported"; reps' copies share the same name and handle.
  const pool = await retailers
    .find({ pool: true }, { projection: { storeName: 1, instagram: 1 } })
    .toArray();
  const byIg = new Map(pool.filter((r) => r.instagram).map((r) => [r.instagram!.toLowerCase(), r._id]));
  const byName = new Map(pool.map((r) => [norm(r.storeName), r._id]));
  const poolId = (name: string, ig: string | null) =>
    (ig && byIg.get(ig.toLowerCase())) || byName.get(norm(name)) || null;

  const actor: CrmActor = { kind: 'admin', id: 'import', name: 'Sheet import' };
  let created = 0;
  let skipped = 0;
  let refreshed = 0;
  let copies = 0;

  const insertPool = async (doc: Partial<CrmRetailer> & { storeName: string }, detail: string) => {
    const at = nowIso();
    const id = crmId(CrmIdPrefix.Retailer);
    await retailers.insertOne({
      ownerName: null, mobile: null, whatsapp: null, address: null, area: null, city: 'Indore', pincode: null,
      categoryId: null, notes: null, status: 'new', notInterested: false, notInterestedReason: null,
      assignedTo: null, createdBy: null, createdAt: at, updatedAt: at, source: 'sheet', phones: [],
      ...doc,
      _id: id,
      pool: true,
      sharedFrom: null,
    } as CrmRetailer);
    await logActivity({ retailerId: id, actor, type: 'retailer_created', detail, at });
    return id;
  };

  for (const s of data.stores) {
    const hit = poolId(s.storeName, s.instagram);
    if (hit) {
      if (REFRESH && APPLY) {
        await retailers.updateOne({ _id: hit }, { $set: researchFields(s) });
        refreshed++;
      } else skipped++;
      continue;
    }
    created++;
    if (!APPLY) continue;
    const at = nowIso();
    const googlePhone: CrmPhone[] = s.googlePhone
      ? [{ number: normalisePhone(s.googlePhone), label: 'Google listing', source: 'google', at }]
      : [];
    const id = await insertPool(
      { storeName: s.storeName, mobile: asMobile(s.googlePhone), address: s.googleAddress, area: s.area, notes: s.notes, phones: googlePhone, ...researchFields(s) },
      `Imported from research sheet (${s.group})`,
    );
    if (s.instagram) byIg.set(s.instagram.toLowerCase(), id);
    byName.set(norm(s.storeName), id);
  }

  // Already-visited stores. The shared row is plain; the rep who visited gets the history.
  for (const v of data.visited) {
    let tid = poolId(v.storeName, v.instagram);
    if (tid) skipped++;
    else {
      created++;
      if (APPLY) {
        tid = await insertPool(
          { storeName: v.storeName, address: v.address, lat: v.lat, lng: v.lng, locationBasis: v.locationBasis ?? 'area', instagram: v.instagram, group: null },
          `Imported from research sheet (visited ${v.visitedOn})`,
        );
      }
    }
    if (!owner) continue;
    if (tid && (await retailers.findOne({ sharedFrom: tid, assignedTo: owner._id }))) continue;
    copies++;
    if (!APPLY || !tid) continue;
    const template = await retailers.findOne({ _id: tid });
    if (!template) continue;
    const copy = await forkLead(template, owner._id, actor);
    const at = nowIso();
    const mobile = asMobile(v.phone);
    const phones = mergePhones(copy.phones ?? [], v.phone ? [{ number: v.phone, label: v.contact, source: 'visit' }] : [], at).phones;
    await retailers.updateOne(
      { _id: copy._id },
      { $set: { ownerName: v.contact, mobile, whatsapp: mobile, notes: v.notes, phones, updatedAt: at } },
    );
    const visitedAt = `${v.visitedOn}T10:00:00.000Z`;
    const steps: CrmStepKey[] = ['store_visited', 'decision_maker_met', 'product_explained', ...(v.interest === 'Interested' ? (['interested'] as CrmStepKey[]) : [])];
    for (const stepKey of steps) {
      await (await crm.checklist()).insertOne({
        _id: crmId(CrmIdPrefix.Checklist), retailerId: copy._id, stepKey, done: true,
        doneBy: owner._id, doneAt: visitedAt, doneDate: v.visitedOn,
      });
    }
    await (await crm.visits()).insertOne({
      _id: crmId(CrmIdPrefix.Visit), retailerId: copy._id, userId: owner._id, date: v.visitedOn,
      checkInAt: visitedAt, checkInLat: null, checkInLng: null, checkOutAt: visitedAt,
      outcome: v.interest === 'Interested' ? 'interested' : null, outcomeReason: null, createdAt: visitedAt,
    });
    await (await crm.followups()).insertOne({
      _id: crmId(CrmIdPrefix.Followup), retailerId: copy._id, userId: owner._id, date: v.followUp, time: null,
      type: 'Phone Call', reason: 'Follow up after intro video', notes: null, status: 'pending', createdAt: at, completedAt: null,
    });
    await recalcStatus(copy._id, actor);
  }

  console.log(
    `${APPLY ? 'created' : 'would create'}: ${created} shared leads   skipped (already present): ${skipped}` +
      `${REFRESH ? `   refreshed: ${refreshed}` : ''}${owner ? `   ${APPLY ? 'copies with history' : 'would add copies with history'}: ${copies}` : ''}`,
  );
  if (!APPLY) console.log('Dry run only. Re-run with --apply to write.');
  await closeCrmDb();
}

main().catch(async (err) => {
  console.error(err);
  await closeCrmDb();
  process.exit(1);
});
