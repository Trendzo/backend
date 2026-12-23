import { z } from 'zod';
import { isLanPrinterHost, isPrinterPort } from '@/shared/pos/printer-host.js';
import { isCalendarDate } from '@/shared/time/ist.js';
import { normalizeCounterPhone } from '@/shared/validation/common.js';
import { GstinValueSchema } from '@/shared/validation/gstin.js';

export const LookupQuery = z.object({
  q: z.string().min(1).max(120),
});

// ── QR scan → register (mobile app scans, web register receives over SSE) ──

/** Resolve a scanned QR/barcode to a product row (for the app's confirm card). */
export const ResolveScanQuery = z.object({
  code: z.string().min(1).max(200),
});

/** Push a confirmed scan to a chosen open register. `target` is a session id or "all". */
export const ScanBody = z.object({
  variantId: z.string().min(1),
  target: z.string().min(1).max(120),
  qty: z.number().int().min(1).max(99).default(1),
});

const LineSchema = z.object({
  variantId: z.string().min(1),
  qty: z.number().int().positive(),
  lineDiscountPaise: z.number().int().min(0).optional(),
});

/** Text that may be left blank: "" and spaces mean "not given". */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => v || null);

/**
 * The buyer at the counter. A phone is stored in one canonical form (so a repeat customer is one profile), a GSTIN is
 * checked (shape, state, check character) because it decides CGST+SGST versus IGST, and a registered buyer must have
 * an address because a B2B tax invoice carries it.
 */
const CustomerSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: optionalText(160),
    phone: z
      .string()
      .trim()
      .max(30)
      .nullish()
      .transform((raw, ctx) => {
        if (!raw) return null;
        const phone = normalizeCounterPhone(raw);
        if (!phone) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid phone number' });
          return z.NEVER;
        }
        return phone;
      }),
    gstin: z
      .string()
      .trim()
      .nullish()
      .transform((v) => v || null)
      .pipe(GstinValueSchema.nullable()),
    address: optionalText(300),
  })
  .refine((c) => !c.gstin || c.address, {
    message: 'A registered buyer needs an address: a B2B tax invoice carries it',
    path: ['address'],
  });

const TenderSchema = z.object({
  method: z.enum(['cash', 'card', 'upi']),
  amountPaise: z.number().int().positive(),
  tenderedPaise: z.number().int().min(0).optional(),
  reference: z.string().max(120).optional(),
});

const PricingMode = z.enum(['tax_inclusive', 'tax_exclusive']);

export const QuoteBody = z.object({
  lines: z.array(LineSchema).min(1),
  billDiscountPaise: z.number().int().min(0).optional(),
  pricingMode: PricingMode.optional(),
});

export const CreateSaleBody = z.object({
  idempotencyKey: z.string().min(8).max(120),
  holdSaleId: z.string().min(1).optional(),
  customer: CustomerSchema.optional(),
  pricingMode: PricingMode.optional(),
  billDiscountPaise: z.number().int().min(0).optional(),
  note: z.string().max(240).optional(),
  lines: z.array(LineSchema).min(1),
  tenders: z.array(TenderSchema).min(1),
});

export const HoldSaleBody = z.object({
  idempotencyKey: z.string().min(8).max(120),
  customer: CustomerSchema.optional(),
  pricingMode: PricingMode.optional(),
  billDiscountPaise: z.number().int().min(0).optional(),
  note: z.string().max(240).optional(),
  lines: z.array(LineSchema).min(1),
});

export const VoidSaleBody = z.object({
  reason: z.string().min(1).max(240),
});

/** The lines of a return, priced by the server before any tender is asked for. */
export const ReturnQuoteBody = z.object({
  lines: z
    .array(
      z.object({
        originalSaleItemId: z.string().min(1),
        qty: z.number().int().positive(),
        restock: z.boolean().optional(),
      }),
    )
    .min(1),
});

export const ReturnSaleBody = z.object({
  idempotencyKey: z.string().min(8).max(120),
  reason: z.string().min(1).max(240),
  lines: z
    .array(
      z.object({
        originalSaleItemId: z.string().min(1),
        qty: z.number().int().positive(),
        restock: z.boolean().optional(),
      }),
    )
    .min(1),
  refundTenders: z.array(TenderSchema).min(1),
});

/**
 * Exchange: hand back original line(s) + sell replacement variant(s). Server computes the
 * net and validates exactly one settlement side — `collectTenders` when the customer owes,
 * `refundTenders` when the store pays back, neither for an even swap.
 */
export const ExchangeSaleBody = z.object({
  idempotencyKey: z.string().min(8).max(120),
  reason: z.string().min(1).max(240),
  returnLines: z
    .array(
      z.object({
        originalSaleItemId: z.string().min(1),
        qty: z.number().int().positive(),
        restock: z.boolean().optional(),
      }),
    )
    .min(1),
  newLines: z.array(LineSchema).min(1),
  collectTenders: z.array(TenderSchema).optional(),
  refundTenders: z.array(TenderSchema).optional(),
  pricingMode: PricingMode.optional(),
});

export const ListSalesQuery = z.object({
  status: z.enum(['held', 'completed', 'voided']).optional(),
  from: z.string().optional(), // ISO date
  to: z.string().optional(),
  cashierId: z.string().optional(),
  tender: z.enum(['cash', 'card', 'upi']).optional(),
  q: z.string().optional(), // invoice number search
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

export const IdParam = z.object({ id: z.string().min(1) });

// ───────────────────────── printer / cash drawer ─────────────────────────

/** Upsert body for a store's printer + cash-drawer config. All fields optional (partial update). */
export const PrinterConfigBody = z.object({
  enabled: z.boolean().optional(),
  connection: z.enum(['network', 'client', 'browser']).optional(),
  host: z
    .string()
    .max(45)
    .refine(isLanPrinterHost, 'Printer address must be a private LAN IPv4 address (192.168.x.x or 10.x.x.x)')
    .nullish(),
  port: z.number().int().refine(isPrinterPort, 'Printer port must be 9100-9109').optional(),
  paperWidth: z.union([z.literal(58), z.literal(80)]).optional(),
  charsPerLine: z.number().int().min(24).max(64).optional(),
  copies: z.number().int().min(1).max(5).optional(),
  headerText: z.string().max(500).nullish(),
  footerText: z.string().max(500).nullish(),
  showGstBreakup: z.boolean().optional(),
  showQr: z.boolean().optional(),
  autoPrintOnSale: z.boolean().optional(),
  cashDrawerEnabled: z.boolean().optional(),
  cashDrawerPin: z.union([z.literal(0), z.literal(1)]).optional(),
  cashDrawerOnlyOnCash: z.boolean().optional(),
  cashDrawerOnSale: z.boolean().optional(),
}).refine((b) => b.connection !== 'network' || Boolean(b.host), {
  message: 'A network printer needs its address',
  path: ['host'],
});

/** ?format= for the reprint endpoint. `pdf` returns the stored GST-invoice URL. */
export const ReceiptQuery = z.object({
  format: z.enum(['json', 'text', 'escpos', 'pdf']).default('json'),
});

/** Trigger a server-side network reprint; optionally pop the drawer with it. */
export const PrintSaleBody = z.object({
  openDrawer: z.boolean().optional(),
});

export const CustomersQuery = z.object({ phone: z.string().min(3).max(20) });

/** A real calendar date `YYYY-MM-DD` on the Indian calendar (the store's business date). */
const BusinessDate = z.string().refine(isCalendarDate, 'Not a real date (YYYY-MM-DD)');
export const SummaryQuery = z.object({ date: BusinessDate.optional() });

// Day open/close (cash reconciliation)
const DateOpt = BusinessDate.optional();
export const DayCurrentQuery = z.object({ date: DateOpt });
export const DayOpenBody = z.object({
  openingFloatPaise: z.number().int().min(0),
  date: DateOpt,
});
export const DayReopenBody = z.object({ reason: z.string().trim().min(3).max(240) });
export const DayCloseBody = z.object({
  countedCashPaise: z.number().int().min(0),
  note: z.string().trim().max(240).optional(),
  date: DateOpt,
});

/** Cash put in or taken out by hand. Expenses and supplier payments record their own movement. */
export const DrawerMovementBody = z
  .object({
    direction: z.enum(['in', 'out']),
    amountPaise: z.number().int().min(1).max(100_000_000),
    reason: z.enum(['float_top_up', 'safe_drop', 'other']),
    note: z.string().trim().max(200).optional(),
    clientKey: z.string().min(8).max(100),
  })
  .strict()
  .refine((m) => m.reason === 'other' || (m.reason === 'float_top_up') === (m.direction === 'in'), 'A float top-up goes in; a safe drop goes out')
  .refine((m) => m.reason !== 'other' || Boolean(m.note), 'Say what the cash was for');
