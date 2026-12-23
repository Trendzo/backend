import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { DeviceCredentialBody } from '@/modules/auth/retailer-auth.validators.js';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './guest.controller.js';

/** The one authenticated guest endpoint: take over a guest's drafts after logging in. Mounted at /retailer. */
const retailerGuestRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.post(
    '/guest/claim',
    { preHandler: requirePermission('listings.create'), schema: { body: DeviceCredentialBody } },
    async (req) => ctrl.claimOnLogin({ auth: getAuth(req), isGuest: req.principal?.tier === 'guest', body: req.body }),
  );
};

export default retailerGuestRoutes;
