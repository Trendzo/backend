import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { db } from '@/db/client.js';
import { retailerAccounts, retailerStores } from '@/db/schema/index.js';
import { isAllowed } from '@/shared/permissions.js';
import { verifyScanTicket } from '@/shared/pos/scan-ticket.js';
import * as scanBus from '@/shared/pos/scan-bus.js';

/**
 * SSE stream for the QR-scan → register feature. Kept in its own plugin (mounted separately in
 * app.ts) so it does NOT inherit pos.routes' header-only `requireAuth` — browser `EventSource`
 * cannot set an `Authorization` header, so the web portal passes a 60-second ticket as `?ticket=`.
 *
 * A web Register page opens `GET /retailer/pos/scan/stream?ticket=&registerId=&label=` and stays
 * connected; the mobile app's `POST /retailer/pos/scan` fans a scanned row here via the scan bus.
 */
const retailerPosStreamRoutes: FastifyPluginAsync = async (app) => {
  app.get('/scan/stream', async (req, reply) => {
    const { ticket, registerId, label } = req.query as {
      ticket?: string;
      registerId?: string;
      label?: string;
    };
    const deny = (code: number, error: string, message: string) =>
      reply.code(code).send({ success: false, error: { code: error, message } });

    // The ticket (minted by POST /scan/stream-ticket) stands in for the Authorization header EventSource cannot send.
    const sub = ticket ? verifyScanTicket(ticket) : null;
    if (!sub) return deny(401, 'unauthorized', 'Invalid or expired ticket');

    // Same gate as every other counter route: an active account whose role may sell, in a store with POS on.
    const account = await db.query.retailerAccounts.findFirst({
      where: eq(retailerAccounts.id, sub),
      columns: { storeId: true, status: true, subRole: true },
    });
    if (!account?.storeId || account.status !== 'active') return deny(404, 'not_found', 'Store not found');
    const store = await db.query.retailerStores.findFirst({
      where: eq(retailerStores.id, account.storeId),
      columns: { posBillingEnabled: true },
    });
    if (!store?.posBillingEnabled) return deny(403, 'forbidden', 'POS billing is not enabled for this store');
    if (!account.subRole || !(await isAllowed('retailer', account.subRole, 'pos.sell'))) {
      return deny(403, 'forbidden', 'Not allowed to sell');
    }
    const storeId = account.storeId;
    const sessionId = (registerId && registerId.trim()) || randomUUID();
    const sessionLabel = (label && label.trim() ? label.trim() : 'Register').slice(0, 120);

    // Take over the socket — bypass the JSON envelope/serializer and stream raw SSE.
    reply.hijack();
    const raw = reply.raw;
    const origin = req.headers.origin;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Disable proxy buffering (nginx) so events flush immediately.
      'X-Accel-Buffering': 'no',
      // @fastify/cors hooks are skipped once hijacked — set CORS manually for the
      // cross-origin portal (Vercel → backend).
      ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Vary': 'Origin' } : {}),
    });

    const write = (row: unknown) => {
      raw.write(`data: ${JSON.stringify(row)}\n\n`);
    };
    scanBus.register({ id: sessionId, label: sessionLabel, storeId, connectedAt: Date.now(), write });

    // Let the client learn its own session identity.
    raw.write(`event: ready\ndata: ${JSON.stringify({ sessionId, label: sessionLabel })}\n\n`);

    // Keep-alive comment so idle connections don't get reaped by proxies.
    const heartbeat = setInterval(() => {
      // A closed socket is cleaned up by its own close handler; writing to it again would only emit an error.
      if (!raw.destroyed && !raw.writableEnded) raw.write(': ping\n\n');
    }, 25000);

    const cleanup = () => {
      clearInterval(heartbeat);
      scanBus.unregister(storeId, sessionId);
    };
    req.raw.on('close', cleanup);
    req.raw.on('error', cleanup);
  });
};

export default retailerPosStreamRoutes;
