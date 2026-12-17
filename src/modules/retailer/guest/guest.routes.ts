import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { AppError } from '@/shared/errors/app-error.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './guest.controller.js';

/** Authenticated guest/claim endpoints, mounted at /retailer. (Mint/refresh are public, under /auth.) */
const retailerGuestRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.get('/guest', async (req) => {
    if (!req.guest) throw AppError.forbidden('Guest workspaces only');
    return ctrl.summary({ guest: req.guest });
  });

  app.post(
    '/guest/claim',
    { preHandler: requirePermission('listings.create'), schema: { body: ctrl.GuestCredentialBody } },
    async (req) => ctrl.claimOnLogin({ auth: getAuth(req), guest: req.guest, body: req.body }),
  );
};

export default retailerGuestRoutes;
