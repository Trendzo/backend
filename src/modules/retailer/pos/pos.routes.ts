import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { getAuth, requireAuth } from '@/shared/auth/middleware.js';
import { requirePermission } from '@/shared/permissions.js';
import { rateLimit } from '@/shared/http/rate-limit.js';
import { requirePosBillingEnabled } from '@/shared/pos/require-pos-billing.js';
import * as ctrl from './pos.controller.js';
import {
  CreateSaleBody,
  CustomersQuery,
  HoldSaleBody,
  IdParam,
  ListSalesQuery,
  LookupQuery,
  PrinterConfigBody,
  PrintSaleBody,
  QuoteBody,
  ReceiptQuery,
  ResolveScanQuery,
  ExchangeSaleBody,
  ReturnQuoteBody,
  ReturnSaleBody,
  ScanBody,
  DayCloseBody,
  DayCurrentQuery,
  DrawerMovementBody,
  DayOpenBody,
  DayReopenBody,
  SummaryQuery,
  VoidSaleBody,
} from './pos.validators.js';

/** Routes that stay open when a store's POS is switched off: reading, taking a sale back, closing the day. */
const windDown = { posWindDown: true };

/** The counter writes money: a runaway loop (or a stuck retry) is stopped well before it matters. */
const writeLimit = rateLimit({ name: 'pos.write', max: 120, windowMs: 60_000, by: 'user' });

const retailerPosRoutes: FastifyPluginAsyncZod = async (app) => {
  app.addHook('preHandler', requireAuth('retailer'));
  // Per-retailer POS opt-in — runs after auth (needs req.auth) and before every route's
  // permission gate. Blocks all POS endpoints with 403 when the store's POS is disabled.
  app.addHook('preHandler', requirePosBillingEnabled());
  app.addHook('preHandler', async (req, reply) => {
    if (req.method !== 'GET') await writeLimit(req, reply);
  });

  app.get(
    '/lookup',
    { preHandler: requirePermission('pos.sell'), schema: { querystring: LookupQuery } },
    async (req) => ctrl.lookup({ auth: getAuth(req), query: req.query }),
  );

  app.post(
    '/quote',
    { preHandler: requirePermission('pos.sell'), schema: { body: QuoteBody } },
    async (req) => ctrl.quote({ auth: getAuth(req), body: req.body }),
  );

  // ── QR scan → register (mobile app scans; web register receives over SSE) ──
  app.get(
    '/scan/resolve',
    { preHandler: requirePermission('pos.sell'), schema: { querystring: ResolveScanQuery } },
    async (req) => ctrl.resolveScan({ auth: getAuth(req), query: req.query }),
  );

  app.get(
    '/registers',
    { preHandler: requirePermission('pos.sell') },
    async (req) => ctrl.listRegisters({ auth: getAuth(req) }),
  );

  app.post(
    '/scan/stream-ticket',
    { preHandler: requirePermission('pos.sell') },
    async (req) => ctrl.scanStreamTicket({ auth: getAuth(req) }),
  );

  app.post(
    '/scan',
    { preHandler: requirePermission('pos.sell'), schema: { body: ScanBody } },
    async (req) => ctrl.pushScan({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/sales',
    { preHandler: requirePermission('pos.sell'), schema: { body: CreateSaleBody } },
    async (req) => ctrl.createSale({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/sales/hold',
    { preHandler: requirePermission('pos.sell'), schema: { body: HoldSaleBody } },
    async (req) => ctrl.holdSale({ auth: getAuth(req), body: req.body }),
  );

  app.post(
    '/sales/:id/void',
    { preHandler: requirePermission('pos.refund'), schema: { params: IdParam, body: VoidSaleBody } },
    async (req) => ctrl.voidSale({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.post(
    '/sales/:id/returns',
    { config: windDown, preHandler: requirePermission('pos.refund'), schema: { params: IdParam, body: ReturnSaleBody } },
    async (req) => ctrl.returnSale({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.post(
    '/sales/:id/returns/quote',
    { config: windDown, preHandler: requirePermission('pos.refund'), schema: { params: IdParam, body: ReturnQuoteBody } },
    async (req) => ctrl.quoteReturn({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.post(
    '/sales/:id/exchange',
    { preHandler: requirePermission('pos.refund'), schema: { params: IdParam, body: ExchangeSaleBody } },
    async (req) => ctrl.exchangeSale({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.get(
    '/sales',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { querystring: ListSalesQuery } },
    async (req) => ctrl.listSales({ auth: getAuth(req), query: req.query }),
  );

  app.get(
    '/held',
    { preHandler: requirePermission('pos.sell') },
    async (req) => ctrl.listHeld({ auth: getAuth(req) }),
  );

  app.delete(
    '/sales/:id',
    { preHandler: requirePermission('pos.sell'), schema: { params: IdParam } },
    async (req) => ctrl.discardHeld({ auth: getAuth(req), id: req.params.id }),
  );

  app.get(
    '/customers',
    { preHandler: requirePermission('pos.sell'), schema: { querystring: CustomersQuery } },
    async (req) => ctrl.listCustomers({ auth: getAuth(req), query: req.query }),
  );

  app.get(
    '/summary',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { querystring: SummaryQuery } },
    async (req) => ctrl.daySummary({ auth: getAuth(req), query: req.query }),
  );

  // Day open/close + cash reconciliation.
  app.get(
    '/day/current',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { querystring: DayCurrentQuery } },
    async (req) => ctrl.dayCurrent({ auth: getAuth(req), query: req.query }),
  );
  app.post(
    '/day/open',
    { preHandler: requirePermission('pos.manage'), schema: { body: DayOpenBody } },
    async (req) => ctrl.dayOpen({ auth: getAuth(req), body: req.body }),
  );
  app.post(
    '/day/close',
    { config: windDown, preHandler: requirePermission('pos.manage'), schema: { body: DayCloseBody } },
    async (req) => ctrl.dayClose({ auth: getAuth(req), body: req.body }),
  );
  app.post(
    '/day/reopen',
    { preHandler: requirePermission('pos.manage'), schema: { body: DayReopenBody } },
    async (req) => ctrl.dayReopen({ auth: getAuth(req), body: req.body }),
  );

  app.get(
    '/sales/:id',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { params: IdParam } },
    async (req) => ctrl.getSale({ auth: getAuth(req), id: req.params.id }),
  );

  app.get(
    '/sales/:id/invoice',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { params: IdParam } },
    async (req) => ctrl.getSaleInvoice({ auth: getAuth(req), id: req.params.id }),
  );

  // ── printer / cash-drawer configuration + actions ──
  app.get(
    '/printer-config',
    { preHandler: requirePermission('pos.settings') },
    async (req) => ctrl.getPrinter({ auth: getAuth(req) }),
  );

  app.put(
    '/printer-config',
    { preHandler: requirePermission('pos.settings'), schema: { body: PrinterConfigBody } },
    async (req) => ctrl.putPrinter({ auth: getAuth(req), body: req.body }),
  );

  app.get(
    '/sales/:id/receipt',
    { config: windDown, preHandler: requirePermission('pos.view'), schema: { params: IdParam, querystring: ReceiptQuery } },
    async (req) => ctrl.getReceipt({ auth: getAuth(req), id: req.params.id, query: req.query }),
  );

  app.post(
    '/sales/:id/print',
    { preHandler: requirePermission('pos.sell'), schema: { params: IdParam, body: PrintSaleBody } },
    async (req) => ctrl.printSale({ auth: getAuth(req), id: req.params.id, body: req.body }),
  );

  app.post(
    '/open-drawer',
    { preHandler: requirePermission('pos.sell') },
    async (req) => ctrl.openDrawer({ auth: getAuth(req) }),
  );

  app.get('/day/movements', { preHandler: requirePermission('pos.view'), schema: { querystring: DayCurrentQuery } }, async (req) =>
    ctrl.listDrawerMovements({ auth: getAuth(req), query: req.query }),
  );
  app.post(
    '/day/movements',
    { preHandler: requirePermission('pos.manage'), schema: { body: DrawerMovementBody } },
    async (req) => ctrl.addDrawerMovement({ auth: getAuth(req), body: req.body }),
  );
};

export default retailerPosRoutes;
