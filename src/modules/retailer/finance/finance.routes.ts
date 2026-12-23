import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import { requirePermission } from '@/shared/permissions.js';
import * as attachments from './attachments.controller.js';

const IdParam = z.object({ id: z.string().min(1) });
const uploadLimit = rateLimit({ name: 'finance.upload', max: 30, windowMs: 60_000, by: 'user' });

const retailerFinanceRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.post('/attachments', { preHandler: [requirePermission('expenses.record'), uploadLimit] }, async (req) =>
    attachments.uploadAttachment({ auth: getAuth(req), req }),
  );
  app.get(
    '/attachments/:id',
    { preHandler: requirePermission('finance.view'), schema: { params: IdParam } },
    async (req) => attachments.attachmentLink({ auth: getAuth(req), id: req.params.id }),
  );
};

export default retailerFinanceRoutes;
