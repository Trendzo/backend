/**
 * Razorpay webhook — the server-to-server source of truth for payment outcomes (the client's
 * verify-payment call is the fast path; this leg converges any capture/failure the device dropped).
 *
 * Signature: HMAC-SHA256 over the RAW request body with RAZORPAY_WEBHOOK_SECRET, compared against
 * X-Razorpay-Signature. This plugin therefore overrides the JSON content-type parser (plugin-scoped
 * — Fastify encapsulation keeps the rest of the app on the normal parser) to receive the buffer.
 *
 * Delivery contract (Razorpay: at-least-once, retried on any non-2xx for 24h):
 *   - each delivery is recorded under its event id (`gateway_events`); one that already FINISHED is
 *     acknowledged without running again
 *   - the handler runs; only if it succeeds is the event marked finished and 200 returned
 *   - if it throws, the event stays unfinished and we answer 5xx so Razorpay re-delivers. The old
 *     "log it and return 200" acknowledged captures whose work had been lost, and Razorpay never
 *     retried them.
 * What each event does lives in shared/payments/webhook-events.ts.
 */
import type { FastifyPluginAsync } from 'fastify';
import { db } from '@/db/client.js';
import { verifyWebhookSignature } from '@/shared/payments/razorpay.js';
import {
  beginGatewayEvent,
  failGatewayEvent,
  finishGatewayEvent,
  gatewayEventId,
} from '@/shared/payments/gateway-events.js';
import { handleRazorpayEvent, type RzpWebhookPayload } from '@/shared/payments/webhook-events.js';

const razorpayWebhookRoutes: FastifyPluginAsync = async (app) => {
  // Raw body for HMAC — scoped to this plugin only.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/', async (req, reply) => {
    const raw = req.body as Buffer;
    const signature = req.headers['x-razorpay-signature'];
    if (typeof signature !== 'string' || !verifyWebhookSignature(raw, signature)) {
      return reply.status(400).send({ ok: false, error: 'bad signature' });
    }

    let parsed: RzpWebhookPayload;
    try {
      parsed = JSON.parse(raw.toString('utf8')) as RzpWebhookPayload;
    } catch {
      return reply.status(400).send({ ok: false, error: 'bad json' });
    }

    const eventId = gatewayEventId(req.headers['x-razorpay-event-id'], raw);
    try {
      const seen = await beginGatewayEvent(db, { eventId, event: parsed.event });
      if (seen.alreadyProcessed) return reply.send({ ok: true, duplicate: true });

      await handleRazorpayEvent(parsed);
      await finishGatewayEvent(db, eventId);
      return reply.send({ ok: true });
    } catch (err) {
      console.error(`[razorpay-webhook] ${parsed.event} ${eventId}: ${(err as Error).message}`);
      await failGatewayEvent(db, eventId, err).catch(() => undefined);
      return reply.status(500).send({ ok: false, error: 'handler failed — retry' });
    }
  });
};

export default razorpayWebhookRoutes;
