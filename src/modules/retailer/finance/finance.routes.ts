import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import { requirePermission } from '@/shared/permissions.js';
import * as attachments from './attachments.controller.js';
import * as bills from './bills.controller.js';
import { CreateBillBody, ListBillsQuery, ReturnBody, SaveBillBody } from './bills.validators.js';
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
};

export default retailerFinanceRoutes;
