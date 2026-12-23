import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import * as ctrl from './checkout.controller.js';
import {
  CancelOrderBody,
  OrderIdParam,
  PaymentFailedBody,
  PlaceGroupOrderBody,
  PlaceOrderBody,
  VerifyPaymentBody,
} from './checkout.validators.js';

// Dry-run pricing moved to the public, optional-auth /pricing surface (single source
// of truth for guests + signed-in users). This module now only places + manages orders.
// A person checks out a handful of times a minute at most; a loop is a bug or an attack, and each
// call can touch the gateway. (Replays are harmless — idempotency — this just bounds the load.)
const placeLimit = rateLimit({ name: 'checkout.place', max: 20, windowMs: 60_000, by: 'user' });
const payLimit = rateLimit({ name: 'checkout.pay', max: 30, windowMs: 60_000, by: 'user' });

const consumerCheckoutRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('consumer'));

  app.post(
    '/',
    { preHandler: placeLimit, schema: { body: PlaceOrderBody } },
    async (req) => ctrl.placeConsumerOrder({ auth: getAuth(req), body: req.body }),
  );

  // Multi-retailer cart: one call, one group, one child order per store (all-or-nothing).
  app.post(
    '/group',
    { preHandler: placeLimit, schema: { body: PlaceGroupOrderBody } },
    async (req) => ctrl.placeConsumerGroupOrder({ auth: getAuth(req), body: req.body }),
  );

  // ── Razorpay two-phase checkout ──
  app.post(
    '/verify-payment',
    { preHandler: payLimit, schema: { body: VerifyPaymentBody } },
    async (req) => ctrl.verifyPayment({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/payment-failed',
    { preHandler: payLimit, schema: { body: PaymentFailedBody } },
    async (req) => ctrl.reportPaymentFailed({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/orders/:id/retry-payment',
    { preHandler: payLimit, schema: { params: OrderIdParam } },
    async (req) => ctrl.retryPayment({ auth: getAuth(req), id: req.params.id }),
  );

  app.post(
    '/group/:id/retry-payment',
    { preHandler: payLimit, schema: { params: OrderIdParam } },
    async (req) => ctrl.retryGroupPayment({ auth: getAuth(req), groupId: req.params.id }),
  );

  app.get('/orders', async (req) => ctrl.listOrders({ auth: getAuth(req) }));

  app.get(
    '/orders/:id',
    { schema: { params: OrderIdParam } },
    async (req) => ctrl.getOrder({ auth: getAuth(req), id: req.params.id }),
  );

  app.get(
    '/orders/:id/invoices',
    { schema: { params: OrderIdParam } },
    async (req) => ctrl.getOrderDocuments({ auth: getAuth(req), id: req.params.id }),
  );

  app.post(
    '/orders/:id/cancel',
    { schema: { params: OrderIdParam, body: CancelOrderBody } },
    async (req) =>
      ctrl.cancelConsumerOrder({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );
};

export default consumerCheckoutRoutes;
