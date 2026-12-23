import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import { requirePermission } from '@/shared/permissions.js';
import * as attachments from './attachments.controller.js';
import * as bills from './bills.controller.js';
import { CreateBillBody, ListBillsQuery, ReturnBody, SaveBillBody } from './bills.validators.js';
import * as payments from './payments.controller.js';
import { AllocationsBody, ExpenseBody, ListPaymentsQuery, PaymentBody, VoidBody } from './payments.validators.js';
import * as itc from './itc.controller.js';
import * as reports from './reports.controller.js';
import { CostBody, CostsQuery, ExpenseSummaryQuery, ProfitQuery } from './reports.controller.js';
import * as suppliers from './suppliers.controller.js';
import { CreateSupplierBody, ListSuppliersQuery, UpdateSupplierBody } from './suppliers.validators.js';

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

  const view = { preHandler: requirePermission('finance.view') };
  const manage = { preHandler: requirePermission('purchases.manage') };

  app.get('/suppliers', { ...view, schema: { querystring: ListSuppliersQuery } }, async (req) =>
    suppliers.listSuppliers({ auth: getAuth(req), query: req.query }),
  );
  app.get('/suppliers/:id', { ...view, schema: { params: IdParam } }, async (req) =>
    suppliers.getSupplier({ auth: getAuth(req), id: req.params.id }),
  );
  app.post('/suppliers', { ...manage, schema: { body: CreateSupplierBody } }, async (req) =>
    suppliers.createSupplier({ auth: getAuth(req), body: req.body }),
  );
  app.patch('/suppliers/:id', { ...manage, schema: { params: IdParam, body: UpdateSupplierBody } }, async (req) =>
    suppliers.updateSupplier({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.get('/purchase-bills', { ...view, schema: { querystring: ListBillsQuery } }, async (req) =>
    bills.listBills({ auth: getAuth(req), query: req.query }),
  );
  app.get('/purchase-bills/:id', { ...view, schema: { params: IdParam } }, async (req) =>
    bills.getBill({ auth: getAuth(req), id: req.params.id }),
  );
  app.post('/purchase-bills', { ...manage, schema: { body: CreateBillBody } }, async (req) =>
    bills.createBill({ auth: getAuth(req), body: req.body }),
  );
  app.put('/purchase-bills/:id', { ...manage, schema: { params: IdParam, body: SaveBillBody } }, async (req) =>
    bills.replaceBill({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );
  app.post('/purchase-bills/:id/post', { ...manage, schema: { params: IdParam } }, async (req) =>
    bills.post({ auth: getAuth(req), id: req.params.id }),
  );
  app.post('/purchase-bills/:id/cancel', { ...manage, schema: { params: IdParam } }, async (req) =>
    bills.cancelBill({ auth: getAuth(req), id: req.params.id }),
  );
  app.post('/purchase-bills/:id/returns', { ...manage, schema: { params: IdParam, body: ReturnBody } }, async (req) =>
    bills.createReturn({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.get('/payments', { ...view, schema: { querystring: ListPaymentsQuery } }, async (req) =>
    payments.listPayments({ auth: getAuth(req), query: req.query }),
  );
  app.post('/payments', { ...manage, schema: { body: PaymentBody } }, async (req) =>
    payments.createPayment({ auth: getAuth(req), body: req.body }),
  );
  app.put('/payments/:id/allocations', { ...manage, schema: { params: IdParam, body: AllocationsBody } }, async (req) =>
    payments.allocatePayment({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );
  app.post('/payments/:id/void', { ...manage, schema: { params: IdParam, body: VoidBody } }, async (req) =>
    payments.cancelPayment({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );
  app.post('/expenses', { preHandler: requirePermission('expenses.record'), schema: { body: ExpenseBody } }, async (req) =>
    payments.createExpense({ auth: getAuth(req), body: req.body }),
  );
  app.post('/purchase-bills/:id/void', { ...manage, schema: { params: IdParam, body: VoidBody } }, async (req) =>
    payments.cancelExpense({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.get('/suppliers/:id/ledger', { ...view, schema: { params: IdParam } }, async (req) =>
    reports.ledger({ auth: getAuth(req), id: req.params.id }),
  );
  app.get('/profit', { ...view, schema: { querystring: ProfitQuery } }, async (req) =>
    reports.profit({ auth: getAuth(req), query: req.query }),
  );
  app.get('/costs', { ...view, schema: { querystring: CostsQuery } }, async (req) =>
    reports.costs({ auth: getAuth(req), query: req.query }),
  );
  app.put('/costs/:variantId', { ...manage, schema: { params: z.object({ variantId: z.string().min(1) }), body: CostBody } }, async (req) =>
    reports.changeCost({ auth: getAuth(req), variantId: req.params.variantId, body: req.body }),
  );
  app.post('/itc/imports', { preHandler: [requirePermission('purchases.manage'), uploadLimit], schema: { querystring: itc.ImportQuery } }, async (req) =>
    itc.upload({ auth: getAuth(req), req, query: req.query }),
  );
  app.get('/itc', { ...view, schema: { querystring: itc.PeriodQuery } }, async (req) =>
    itc.read({ auth: getAuth(req), query: req.query }),
  );
  app.put('/itc/decisions', { ...manage, schema: { body: itc.DecisionBody } }, async (req) =>
    itc.saveDecision({ auth: getAuth(req), body: req.body }),
  );
  app.put('/itc/filed', { ...manage, schema: { body: itc.FiledBody } }, async (req) =>
    itc.markFiled({ auth: getAuth(req), body: req.body }),
  );
  app.post('/itc/drafts', { ...manage, schema: { body: itc.DraftBody } }, async (req) =>
    itc.draftFromLine({ auth: getAuth(req), body: req.body }),
  );
  app.get('/payables', view, async (req) => reports.outstanding({ auth: getAuth(req) }));
  app.get('/expenses/summary', { ...view, schema: { querystring: ExpenseSummaryQuery } }, async (req) =>
    reports.expenses({ auth: getAuth(req), query: req.query }),
  );
};

export default retailerFinanceRoutes;
