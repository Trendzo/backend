import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import * as ctrl from './wallet.controller.js';
import {
  DisburseBody,
  EscheatBody,
  IdParam,
  ListWalletPayoutsQuery,
  MarkFailedBody,
  MarkPaidBody,
} from './wallet.validators.js';

const adminWalletRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get(
    '/wallet-payouts',
    {
      preHandler: requirePermission('wallet_payouts.process'),
      schema: { querystring: ListWalletPayoutsQuery },
    },
    async (req) => ctrl.listWalletPayouts({ query: req.query }),
  );

  app.post(
    '/wallet-payouts/:id/disburse',
    {
      preHandler: requirePermission('wallet_payouts.process'),
      schema: { params: IdParam, body: DisburseBody },
    },
    async (req) =>
      ctrl.disburseWalletPayout({ id: req.params.id, body: req.body, auth: getAuth(req), requestId: req.id }),
  );

  app.post(
    '/wallet-payouts/:id/paid',
    {
      preHandler: requirePermission('wallet_payouts.process'),
      schema: { params: IdParam, body: MarkPaidBody },
    },
    async (req) =>
      ctrl.markWalletPayoutPaid({ id: req.params.id, body: req.body, auth: getAuth(req), requestId: req.id }),
  );

  app.post(
    '/wallet-payouts/:id/failed',
    {
      preHandler: requirePermission('wallet_payouts.process'),
      schema: { params: IdParam, body: MarkFailedBody },
    },
    async (req) =>
      ctrl.markWalletPayoutFailed({ id: req.params.id, body: req.body, auth: getAuth(req), requestId: req.id }),
  );

  app.post(
    '/wallet-payouts/:id/escheat',
    {
      preHandler: requirePermission('wallet_payouts.process'),
      schema: { params: IdParam, body: EscheatBody },
    },
    async (req) =>
      ctrl.escheatWalletPayout({ id: req.params.id, body: req.body, auth: getAuth(req), requestId: req.id }),
  );
};

export default adminWalletRoutes;
