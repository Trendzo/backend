import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './verification.controller.js';
import { DetailsBody, DocumentBody, DocumentParam, SubmitBody } from './verification.validators.js';

/**
 * The retailer's own verification (KYC): get the form + status, fill in details and
 * documents, submit, and fix whatever the reviewer sent back. Open to every signed-up store
 * (route-policy tier `unverified`): it is how a store becomes verified.
 */
const retailerVerificationRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.get('/', { preHandler: requirePermission('compliance.view') }, async (req) =>
    ctrl.getVerification({ auth: getAuth(req) }),
  );
  app.put('/details', { preHandler: requirePermission('kyc.respond'), schema: { body: DetailsBody } }, async (req) =>
    ctrl.putDetails({ auth: getAuth(req), body: req.body }),
  );
  app.put(
    '/documents/:kind',
    { preHandler: requirePermission('kyc.respond'), schema: { params: DocumentParam, body: DocumentBody } },
    async (req) => ctrl.putDocument({ auth: getAuth(req), params: req.params, body: req.body }),
  );
  app.post('/submit', { preHandler: requirePermission('kyc.respond'), schema: { body: SubmitBody } }, async (req) =>
    ctrl.submit({ auth: getAuth(req), body: req.body }),
  );
};

export default retailerVerificationRoutes;
