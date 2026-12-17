/**
 * What a guest token may call. DENY BY DEFAULT: a guest is a retailer-kind principal, so
 * without this every /retailer/* route (orders, POS, payouts, settings...) would accept it.
 * Going live is blocked separately by assertCanPublish (listings.controller) so a guest can
 * still reach the draft endpoints.
 */
const ALLOWED: Array<{ methods?: string[]; prefix: string }> = [
  { prefix: '/retailer/listings' },
  { prefix: '/retailer/variants' },
  { prefix: '/retailer/product-chat' },
  { prefix: '/retailer/guest' },
  { methods: ['GET'], prefix: '/retailer/me/permissions' },
  { methods: ['POST'], prefix: '/retailer/ai-catalog-beta/mockups' },
  // The "create with AI photos" flow: generate, poll, approve/reject.
  { prefix: '/retailer/ai-catalog-beta/submissions' },
  { methods: ['POST'], prefix: '/uploads' },
];

/** Under an allowed prefix but still off limits: publishing creates a listing outside the cap. */
const DENIED: RegExp[] = [/^\/retailer\/ai-catalog-beta\/submissions\/[^/]+\/publish$/];

/** `path` may carry the /api/v1 prefix and a query string. */
export function isGuestAllowed(method: string, rawPath: string): boolean {
  const path = (rawPath.split('?')[0] ?? '').replace(/^\/api\/v\d+/, '');
  if (DENIED.some((re) => re.test(path))) return false;
  const m = method.toUpperCase();
  return ALLOWED.some(
    (a) =>
      (!a.methods || a.methods.includes(m)) &&
      (path === a.prefix || path.startsWith(`${a.prefix}/`)),
  );
}
