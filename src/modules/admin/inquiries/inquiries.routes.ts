import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './inquiries.controller.js';
import { IdParam, ListInquiriesQuery, UpdateInquiryBody } from './inquiries.validators.js';

/**
 * Admin queue for the Contact + Store-partner forms on trendzonow.com. Reuses the dispute
 * permissions (view = everyone on the support desk, update = ops/super) instead of adding
 * a new action to every role matrix.
 */
const adminInquiriesRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get(
    '/',
    { preHandler: requirePermission('disputes.view'), schema: { querystring: ListInquiriesQuery } },
    async (req) => ctrl.listInquiries({ query: req.query }),
  );

  app.get('/new-count', { preHandler: requirePermission('disputes.view') }, async () =>
    ctrl.newInquiryCount(),
  );

  app.patch(
    '/:id',
    {
      preHandler: requirePermission('disputes.decide'),
      schema: { params: IdParam, body: UpdateInquiryBody },
    },
    async (req) => ctrl.updateInquiry({ id: req.params.id, body: req.body, auth: getAuth(req) }),
  );
};

export default adminInquiriesRoutes;
