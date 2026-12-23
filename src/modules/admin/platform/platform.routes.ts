import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import '@/shared/settings/definitions.js'; // registers every setting
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './platform.controller.js';
import { CapabilityParam, ModeBody, SettingsPatchBody } from './platform.validators.js';

const adminPlatformRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get('/delegation-modes', async () => ctrl.getDelegationModes());

  app.patch(
    '/delegation-modes/:capability',
    { schema: { params: CapabilityParam, body: ModeBody } },
    async (req) =>
      ctrl.setDelegationMode({ capability: req.params.capability, body: req.body }),
  );

  // Retailer settings registry: signup & trial limits, verification, store defaults, accounts.
  app.get('/settings', { preHandler: requirePermission('platform_config.view') }, async () => ctrl.getSettings());
  app.patch(
    '/settings',
    { preHandler: requirePermission('platform_config.edit'), schema: { body: SettingsPatchBody } },
    async (req) => ctrl.patchSettings({ adminId: getAuth(req).sub, body: req.body }),
  );
};

export default adminPlatformRoutes;
