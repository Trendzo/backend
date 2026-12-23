import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './order-money-repair.controller.js';
import { RepairOrderMoneyBody } from './order-money-repair.validators.js';

const adminOrderMoneyRepairRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.post(
    '/orders/repair-money',
    { preHandler: requirePermission('payouts.initiate'), schema: { body: RepairOrderMoneyBody } },
    async (req) => ctrl.repairOrderMoney({ auth: getAuth(req), body: req.body, requestId: req.id }),
  );
};

export default adminOrderMoneyRepairRoutes;
