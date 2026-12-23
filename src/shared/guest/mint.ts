/**
 * Guest workspace: a retailer account + store with status 'guest' and no identity, so every
 * catalogue / upload / chat endpoint works unchanged. The app keeps the device credential and
 * stays signed in through it (shared/sessions). Signing up later upgrades this SAME account
 * in place (guest/upgrade.ts); logging in to an existing account moves its rows (guest/claim.ts).
 */
import { db } from '@/db/client.js';
import { bump, todayUtc } from '@/shared/allowance/quota.js';
import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { startDeviceSession, hashIp } from '@/shared/sessions/device-session.js';
import { SIGNUP_SETTINGS } from '@/shared/settings/definitions.js';
import { readSettings } from '@/shared/settings/registry.js';
import { createRetailerWorkspace } from '@/shared/store/workspace.js';

/** Public: is the guest trial offered? (drives the "Explore first" entry points) */
export async function guestConfig() {
  const cfg = await readSettings(SIGNUP_SETTINGS);
  return { enabled: cfg.guestEnabled, signupEnabled: cfg.signupEnabled };
}

/** Start a guest workspace. A per-IP daily cap bounds minting (the device id is client-supplied). */
export async function mintGuest(input: { ip: string | undefined }) {
  const cfg = await readSettings(SIGNUP_SETTINGS);
  if (!cfg.guestEnabled) {
    throw new AppError(403, ErrorCode.GuestModeDisabled, 'The free trial is not available right now. Please create an account.');
  }
  if (!(await bump(`ip:${hashIp(input.ip)}`, todayUtc(), 'mint', cfg.mintsPerIpPerDay))) {
    throw new AppError(429, ErrorCode.RateLimited, 'Too many trials started from this network today. Please create an account.');
  }
  return db.transaction(async (tx) => {
    const { accountId } = await createRetailerWorkspace(tx, { status: 'guest', storeName: 'My store' });
    return startDeviceSession({ accountId, subRole: 'owner', ip: input.ip }, tx);
  });
}
