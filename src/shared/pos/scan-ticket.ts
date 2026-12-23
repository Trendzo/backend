/**
 * A browser `EventSource` cannot send an Authorization header, so the register page used to put its 15-minute access
 * token in the stream URL, where proxies and logs keep it. It now trades the token (sent as a header) for a ticket
 * that opens that one stream and is worthless a minute later or anywhere else: it carries its own audience and no
 * token kind, so no route accepts it as a login.
 */
import jwt from 'jsonwebtoken';
import { env } from '@/config/env.js';

const AUDIENCE = 'pos-scan-stream';
export const SCAN_TICKET_TTL_SECONDS = 60;

export function signScanTicket(accountId: string): string {
  return jwt.sign({ sub: accountId }, env.JWT_ACCESS_SECRET, {
    audience: AUDIENCE,
    expiresIn: SCAN_TICKET_TTL_SECONDS,
  });
}

/** The account the ticket was issued to, or null if it is forged, expired or not a ticket. */
export function verifyScanTicket(ticket: string): string | null {
  try {
    const decoded = jwt.verify(ticket, env.JWT_ACCESS_SECRET, { audience: AUDIENCE });
    return typeof decoded === 'object' && typeof decoded.sub === 'string' ? decoded.sub : null;
  } catch {
    return null;
  }
}
