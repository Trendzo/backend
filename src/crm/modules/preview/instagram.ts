import { AppError, ErrorCode } from '@/shared/errors/app-error.js';
import { ok } from '@/shared/http/envelope.js';

/**
 * Public Instagram profile preview, built with NO Meta/Facebook API key.
 *
 * Instagram serves Open Graph tags on public profile pages (that is how link previews in
 * WhatsApp/iMessage work), carrying the display name, the follower/following/post counts and a
 * small avatar. We read just those and nothing else: no login, no scraping of the feed, no
 * private data. When Instagram serves a login wall, rate-limits us or the account does not
 * exist, the preview degrades to `status: 'unavailable' | 'not_found'` and the UI falls back to
 * a plain "Open on Instagram" link.
 *
 * Everything is cached in memory: the sales team opens the same few dozen stores repeatedly and
 * Instagram throttles anonymous clients that ask too often.
 */

export type InstagramPreview = {
  handle: string;
  url: string;
  status: 'ok' | 'not_found' | 'unavailable';
  name: string | null;
  followers: string | null;
  following: string | null;
  posts: string | null;
  /** `data:` URI (the CDN URL is signed, expires and rejects hotlinking). */
  avatar: string | null;
  fetched_at: string;
};

const HANDLE_RE = /^[A-Za-z0-9._]{1,30}$/;
const OK_TTL_MS = 12 * 60 * 60 * 1000;
const FAIL_TTL_MS = 20 * 60 * 1000;
const MAX_AVATAR_BYTES = 300_000;
// Deliberately the short UA: with a full "AppleWebKit ... Safari" browser string Instagram serves its
// JS app shell (no Open Graph tags); this plain one gets the server-rendered tags a link unfurler sees.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120';

const cache = new Map<string, { at: number; value: InstagramPreview }>();
const inflight = new Map<string, Promise<InstagramPreview>>();

export function normaliseHandle(raw: string): string | null {
  let h = raw.trim();
  // Accept a pasted profile URL; only then are a trailing slash / query meaningful.
  const url = /^https?:\/\/(?:www\.)?instagram\.com\/([^/?#]+)/i.exec(h);
  if (url) h = url[1]!;
  h = h.replace(/^@/, '');
  return HANDLE_RE.test(h) ? h : null;
}

/** Decode the handful of HTML entities Instagram emits (named + numeric, incl. emoji). */
export function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => safeCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function safeCodePoint(n: number): string {
  try {
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
  } catch {
    return '';
  }
}

function metaContent(html: string, key: string): string | null {
  // Attribute order varies, so match the tag first and pull `content` out of it.
  const tag = new RegExp(`<meta[^>]+(?:property|name)="${key}"[^>]*>`, 'i').exec(html)?.[0];
  if (!tag) return null;
  const content = /content="([^"]*)"/i.exec(tag)?.[1];
  return content === undefined ? null : decodeEntities(content);
}

/** Pure parser — separated from the network so it can be tested against saved pages. */
export function parseInstagramHtml(html: string, handle: string) {
  const title = metaContent(html, 'og:title');
  const description = metaContent(html, 'og:description');
  const image = metaContent(html, 'og:image');

  // "FASHION FEVER 🧿 (@fashion_fever_indore) • Instagram photos and videos"
  let name: string | null = null;
  if (title) {
    const m = /^(.*?)\s*\(@[^)]+\)/.exec(title);
    name = (m?.[1] ?? '').trim() || null;
  }
  // "85K Followers, 11 Following, 2,819 Posts - See Instagram photos and videos from ..."
  const counts = description
    ? /([\d.,]+[KMB]?)\s+Followers?,\s*([\d.,]+[KMB]?)\s+Following,\s*([\d.,]+[KMB]?)\s+Posts?/i.exec(description)
    : null;
  const isProfile = Boolean(counts) || (title ? title.toLowerCase().includes(`@${handle.toLowerCase()}`) : false);
  return {
    isProfile,
    name,
    followers: counts?.[1] ?? null,
    following: counts?.[2] ?? null,
    posts: counts?.[3] ?? null,
    image,
  };
}

async function fetchAvatar(url: string | null): Promise<string | null> {
  if (!url) return null;
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    host = u.hostname;
  } catch {
    return null;
  }
  // Only Instagram's own CDN — og:image is attacker-influenceable text, never fetch arbitrary hosts.
  if (!host.endsWith('.cdninstagram.com') && !host.endsWith('.fbcdn.net')) return null;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') ?? '';
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_AVATAR_BYTES) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

async function load(handle: string): Promise<InstagramPreview> {
  const url = `https://www.instagram.com/${handle}/`;
  const base = { handle, url, name: null, followers: null, following: null, posts: null, avatar: null };
  const fetched_at = new Date().toISOString();
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
      redirect: 'follow',
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return { ...base, status: 'not_found', fetched_at };
    if (!res.ok) return { ...base, status: 'unavailable', fetched_at };
    const parsed = parseInstagramHtml(await res.text(), handle);
    // A login wall returns 200 with generic tags and no counts.
    if (!parsed.isProfile) return { ...base, status: 'unavailable', fetched_at };
    return {
      ...base,
      status: 'ok',
      name: parsed.name,
      followers: parsed.followers,
      following: parsed.following,
      posts: parsed.posts,
      avatar: await fetchAvatar(parsed.image),
      fetched_at,
    };
  } catch {
    return { ...base, status: 'unavailable', fetched_at };
  }
}

export async function getInstagramPreview(rawHandle: string): Promise<InstagramPreview> {
  const handle = normaliseHandle(rawHandle);
  if (!handle) throw new AppError(400, ErrorCode.ValidationError, 'Invalid Instagram handle');
  const key = handle.toLowerCase();

  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.value.status === 'ok' ? OK_TTL_MS : FAIL_TTL_MS)) return hit.value;

  const pending = inflight.get(key);
  if (pending) return pending;
  const p = load(handle)
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export async function instagramPreviewHandler(handle: string) {
  return ok(await getInstagramPreview(handle));
}
