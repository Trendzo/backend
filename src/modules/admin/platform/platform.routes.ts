import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import * as ctrl from './platform.controller.js';
import { CapabilityParam, GuestModeBody, ModeBody } from './platform.validators.js';

const adminPlatformRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get('/delegation-modes', async () => ctrl.getDelegationModes());

  app.patch(
    '/delegation-modes/:capability',
    { schema: { params: CapabilityParam, body: ModeBody } },
    async (req) =>
      ctrl.setDelegationMode({ capability: req.params.capability, body: req.body }),
  );

  // Guest mode (retailer app try-before-signup): limits, kill switch, usage snapshot.
  app.get('/guest-mode', async () => ctrl.getGuestMode());
  app.patch('/guest-mode', { schema: { body: GuestModeBody } }, async (req) =>
    ctrl.setGuestMode({ adminId: getAuth(req).sub, body: req.body }),
  );
};

export default adminPlatformRoutes;
