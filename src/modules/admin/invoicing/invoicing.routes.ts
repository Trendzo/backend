import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { reconciliationCounts } from '@/shared/gst-recon/service.js';
import { ok } from '@/shared/http/envelope.js';
import { requirePermission } from '@/shared/permissions.js';
import { RETURN_PERIOD_RE } from '@/shared/time/ist.js';
import * as ctrl from './invoicing.controller.js';
import {
  GenerateGstReturnBody,
  IssueCommissionInvoiceBody,
  RepairDocumentsBody,
  IssueCreditNoteBody,
  IssueInvoiceBody,
} from './invoicing.validators.js';

const adminInvoicingRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('admin'));

  app.get(
    '/gst-returns',
    { preHandler: requirePermission('invoicing.gst_returns.generate') },
    async () => ctrl.listGstReturns(),
  );

  app.post(
    '/gst-returns/generate',
    {
      preHandler: requirePermission('invoicing.gst_returns.generate'),
      schema: { body: GenerateGstReturnBody },
    },
    async (req) => ctrl.generateGstReturn({ body: req.body }),
  );

  app.get('/gst-exports', { preHandler: requirePermission('invoicing.gst_returns.generate') }, async () => ctrl.listPlatformExports());
  app.post(
    '/gst-exports',
    {
      preHandler: requirePermission('invoicing.gst_returns.generate'),
      schema: { body: z.object({ period: z.string().regex(RETURN_PERIOD_RE, 'period must be YYYY-MM or YYYY-Qn') }) },
    },
    async (req) => ctrl.createPlatformExport({ auth: getAuth(req), period: req.body.period }),
  );

  app.get(
    '/itc-reconciliation',
    {
      preHandler: requirePermission('invoicing.gst_returns.generate'),
      schema: { querystring: z.object({ storeId: z.string().min(1), period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }) },
    },
    async (req) => ok(await reconciliationCounts(req.query.storeId, req.query.period)),
  );

  app.post(
    '/invoices/issue',
    {
      preHandler: requirePermission('invoicing.issue'),
      schema: { body: IssueInvoiceBody },
    },
    async (req) => ctrl.issueInvoiceManual({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/credit-notes/issue',
    {
      preHandler: requirePermission('invoicing.issue'),
      schema: { body: IssueCreditNoteBody },
    },
    async (req) => ctrl.issueCreditNoteManual({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/invoices/commission/issue',
    {
      preHandler: requirePermission('invoicing.issue'),
      schema: { body: IssueCommissionInvoiceBody },
    },
    async (req) => ctrl.issueCommissionInvoiceManual({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/invoices/repair',
    { preHandler: requirePermission('invoicing.issue'), schema: { body: RepairDocumentsBody } },
    async (req) => ctrl.repairDocumentsManual({ auth: getAuth(req), body: req.body, requestId: req.id }),
  );
};

export default adminInvoicingRoutes;
