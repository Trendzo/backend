/**
 * The lowest tier that may call a route, by path prefix. FAILS CLOSED: a retailer-kind token
 * reaching any route not listed here needs a verified store, so a new /retailer/* endpoint is
 * never accidentally open to guests or unverified stores (which cost AI money and must not
 * move customer money). test/route-policy.test.ts pins the full list of open routes so
 * widening access is always a visible, deliberate diff.
 *
 * Metering is separate: a route listed here that spends AI/storage also calls
 * consumeAllowance() in its controller.
 */
import type { Tier } from './tiers.js';

type Rule = { prefix: string; methods?: readonly string[]; exact?: boolean; min: Tier };

const RULES: readonly Rule[] = [
  // Publishing creates a listing outside the product cap and goes live: verified only.
  { prefix: '/retailer/ai-catalog-beta/submissions/:id/publish', min: 'verified' },

  // ---- guest: build drafts (products, photos, AI).
  { prefix: '/retailer/listings', min: 'guest' },
  { prefix: '/retailer/variants', min: 'guest' },
  { prefix: '/retailer/product-chat', min: 'guest' },
  { prefix: '/retailer/me', exact: true, methods: ['GET'], min: 'guest' },
  { prefix: '/retailer/me/permissions', methods: ['GET'], min: 'guest' },
  { prefix: '/retailer/ai-catalog-beta/mockups', methods: ['POST'], min: 'guest' },
  { prefix: '/retailer/ai-catalog-beta/submissions', min: 'guest' },
  { prefix: '/uploads', methods: ['POST'], min: 'guest' },

  // ---- unverified: a signed-up store may set itself up and get verified.
  { prefix: '/retailer/verification', min: 'unverified' },
  { prefix: '/retailer/guest', min: 'unverified' },
  { prefix: '/retailer/store', min: 'unverified' },
  { prefix: '/retailer/terms', min: 'unverified' },
  { prefix: '/retailer/privacy', min: 'unverified' },
  { prefix: '/retailer/brands', min: 'unverified' },
  { prefix: '/retailer/media', min: 'unverified' },
  { prefix: '/retailer/catalog', min: 'unverified' },
  { prefix: '/retailer/banners', min: 'unverified' },
  { prefix: '/retailer/inbox', min: 'unverified' },
  { prefix: '/retailer/notification-prefs', min: 'unverified' },
  { prefix: '/retailer/push', min: 'unverified' },
  { prefix: '/retailer/push-subscriptions', min: 'unverified' },
  { prefix: '/retailer/change-requests', min: 'unverified' },
  { prefix: '/retailer/account', min: 'unverified' },
  { prefix: '/retailer/issues', min: 'unverified' },
  { prefix: '/retailer/staff', min: 'unverified' }, // further gated by the staff settings
];

/** Normalise a concrete path to the policy's `:id` form so the publish rule can match. */
const normalise = (rawPath: string) =>
  (rawPath.split('?')[0] ?? '')
    .replace(/^\/api\/v\d+/, '')
    .replace(/^(\/retailer\/ai-catalog-beta\/submissions\/)[^/]+(\/publish)$/, '$1:id$2');

export function minTierFor(method: string, rawPath: string): Tier {
  const path = normalise(rawPath);
  const m = method.toUpperCase();
  const hit = RULES.find(
    (r) =>
      (!r.methods || r.methods.includes(m)) &&
      (path === r.prefix || (!r.exact && path.startsWith(`${r.prefix}/`))),
  );
  return hit?.min ?? 'verified';
}

/** For the route-policy test: every rule that opens a route to a non-verified tier. */
export const OPEN_RULES = RULES.filter((r) => r.min !== 'verified');
