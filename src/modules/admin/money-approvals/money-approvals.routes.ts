import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './money-approvals.controller.js';
import {
  DecideBody,
  IdParam,
  ListApprovalsQuery,
  RejectBody,
} from './money-approvals.validators.js';

/**
 * Checker side of maker-checker. The requesting side lives in each money action's own route
 * (it knows the payload); this is the shared inbox where a second admin decides.
 */
const adminMoneyApprovalsRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get(
    '/money-approvals',
    { preHandler: requirePermission('money_approvals.view'), schema: { querystring: ListApprovalsQuery } },
    async (req) => ctrl.listApprovals({ query: req.query }),
  );

  app.post(
    '/money-approvals/:id/approve',
    {
      preHandler: requirePermission('money_approvals.decide'),
      schema: { params: IdParam, body: DecideBody },
    },
    async (req) =>
      ctrl.decide({ id: req.params.id, decision: 'approved', note: req.body.note, auth: getAuth(req) }),
  );

  app.post(
    '/money-approvals/:id/reject',
    {
      preHandler: requirePermission('money_approvals.decide'),
      schema: { params: IdParam, body: RejectBody },
    },
    async (req) =>
      ctrl.decide({ id: req.params.id, decision: 'rejected', note: req.body.note, auth: getAuth(req) }),
  );
};

export default adminMoneyApprovalsRoutes;
