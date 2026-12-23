import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './ai-catalog-beta.controller.js';
import { activeImageProvider } from '@/shared/ai-image.js';
import { env } from '@/config/env.js';
import { ok } from '@/shared/http/envelope.js';
import { allowanceOf } from '@/shared/allowance/principal.js';
import { withAllowance } from '@/shared/allowance/quota.js';
import {
  DecisionBody,
  IdParam,
  ListQuery,
  MockupsBody,
  PublishBody,
  SubmissionBody,
  TryOnBody,
} from './ai-catalog-beta.validators.js';

/**
 * BETA AI-catalog flow (product-LAST): generate a multi-angle set from uploaded
 * apparel (+ optional design) -> approve/deny -> add product details -> create
 * a product. Coexists with the legacy product-FIRST ai-catalog module.
 */
const aiCatalogBetaRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));

  app.get(
    '/ai-catalog-beta/submissions',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { querystring: ListQuery },
    },
    async (req) => ctrl.listSubmissions({ auth: getAuth(req), query: req.query }),
  );

  app.get(
    '/ai-catalog-beta/submissions/:id',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { params: IdParam },
    },
    async (req) => ctrl.getSubmission({ auth: getAuth(req), id: req.params.id }),
  );

  app.post(
    '/ai-catalog-beta/submissions',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { body: SubmissionBody },
    },
    async (req) => {
      const ai = activeImageProvider();
      req.log.info({ ...ai, mode: req.body.mode, route: 'submissions' }, 'ai-catalog generate');
      try {
        return await ctrl.createSubmission({ auth: getAuth(req), who: allowanceOf(req), body: req.body });
      } catch (err) {
        req.log.error(
          { provider: ai.provider, error: err instanceof Error ? err.message : String(err) },
          'ai-catalog generate failed',
        );
        throw err;
      }
    },
  );

  app.post(
    '/ai-catalog-beta/submissions/:id/decision',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { params: IdParam, body: DecisionBody },
    },
    async (req) =>
      ctrl.decide({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.post(
    '/ai-catalog-beta/submissions/:id/publish',
    {
      preHandler: requirePermission('listings.create'),
      schema: { params: IdParam, body: PublishBody },
    },
    async (req) =>
      ctrl.publish({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  // Stateless quick mockups — generate the angle set, return URLs, no product.
  app.post(
    '/ai-catalog-beta/mockups',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { body: MockupsBody },
    },
    async (req) => {
      const ai = activeImageProvider();
      req.log.info({ ...ai, mode: req.body.mode, route: 'mockups' }, 'ai-catalog generate');
      try {
        // Guest / unverified: one AI run of the tier's allowance, refunded when generation fails.
        return await withAllowance(allowanceOf(req), 'mockup', () =>
          ctrl.quickMockups({ auth: getAuth(req), body: req.body }),
        );
      } catch (err) {
        req.log.error(
          { provider: ai.provider, error: err instanceof Error ? err.message : String(err) },
          'ai-catalog generate failed',
        );
        throw err;
      }
    },
  );

  // What the server wants the app to do. `skipMockupGeneration` is an operator switch (env), not
  // a user choice: the app routes "create with AI photos" through the copy-only path when set.
  app.get('/ai-catalog-beta/config', async () =>
    ok({ skipMockupGeneration: env.RETAILER_SKIP_MOCKUP_GENERATION === 'true' }));

  // Copy only: name + descriptions drafted from the photos, no image generation.
  app.post(
    '/ai-catalog-beta/copy',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { body: MockupsBody },
    },
    async (req) => ctrl.quickCopy({ auth: getAuth(req), body: req.body }),
  );

  // Customer virtual try-on (Vertex virtual-try-on-001).
  app.post(
    '/ai-catalog-beta/tryon',
    {
      preHandler: requirePermission('ai_catalog.generate'),
      schema: { body: TryOnBody },
    },
    async (req) => ctrl.tryOn({ auth: getAuth(req), body: req.body }),
  );
};

export default aiCatalogBetaRoutes;
