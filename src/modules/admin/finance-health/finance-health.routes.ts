import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './finance-health.controller.js';

/**
 * Finance health: the invariant checker's latest result, and a way to run it now. Read-only on the money
 * tables (a run writes only its own log row), so one permission covers both.
 */
const adminFinanceHealthRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get('/finance-health', { preHandler: requirePermission('finance_health.view') }, async () => ctrl.overview());
  app.post('/finance-health/run', { preHandler: requirePermission('finance_health.view') }, async () => ctrl.runNow());
};

export default adminFinanceHealthRoutes;
