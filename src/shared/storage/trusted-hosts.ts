import { env } from '@/config/env.js';

/**
 * Hosts a media URL may point at: our own storage/CDN only. Derived from env so tests
 * (STORAGE_DRIVER=memory -> memory.test) need no special-casing.
 *
 * Used wherever a client-supplied URL would otherwise be trusted: festival-theme assets
 * and, since the product chat started sending retailer photos to the AI provider, every
 * server-side image fetch (`fetchReferenceImage`) — a stray https://internal-host/ URL
 * must never make our server issue the request.
 *
 * `TRUSTED_MEDIA_EXTRA_HOSTS` (comma-separated hosts) covers legacy media hosts that
 * still back stored rows (e.g. the pre-MinIO CloudFront distribution).
 */
export function trustedAssetHosts(): Set<string> {
  const hosts = new Set<string>();
  if (env.S3_PUBLIC_BASE_URL) hosts.add(new URL(env.S3_PUBLIC_BASE_URL).host);
  if (env.STORAGE_DRIVER === 'cloudinary' || env.CLOUDINARY_CLOUD_NAME) hosts.add('res.cloudinary.com');
  if (env.STORAGE_DRIVER === 'memory') hosts.add('memory.test');
  for (const host of (env.TRUSTED_MEDIA_EXTRA_HOSTS ?? '').split(',')) {
    const trimmed = host.trim().toLowerCase();
    if (trimmed) hosts.add(trimmed);
  }
  return hosts;
}

/** True for an https URL whose host is one of ours. Never throws. */
export function isTrustedMediaUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === 'https:' && trustedAssetHosts().has(parsed.host.toLowerCase());
}
