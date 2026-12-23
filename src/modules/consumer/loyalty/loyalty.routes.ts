import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import * as ctrl from './loyalty.controller.js';
import { TxnListQuery } from './loyalty.validators.js';

const claimLimit = rateLimit({ name: 'loyalty.claim', max: 30, windowMs: 60_000, by: 'user' });

const consumerLoyaltyRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('consumer'));

  app.get(
    '/',
    { schema: { querystring: TxnListQuery } },
    async (req) => ctrl.getLoyalty({ auth: getAuth(req), query: req.query }),
  );

  // The daily streak: read where the customer stands, then claim today's reward.
  app.get('/daily', async (req) => ctrl.getDailyReward({ auth: getAuth(req) }));
  app.post('/daily/claim', { preHandler: claimLimit }, async (req) => ctrl.claimDaily({ auth: getAuth(req) }));

  // First style-quiz completion (paid once).
  app.post('/quiz/complete', { preHandler: claimLimit }, async (req) => ctrl.completeQuiz({ auth: getAuth(req) }));
};

export default consumerLoyaltyRoutes;
