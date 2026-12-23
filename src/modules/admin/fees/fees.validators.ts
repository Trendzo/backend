import { z } from 'zod';
import { ApprovalFields } from '@/shared/approvals/fields.js';

export const IdParam = z.object({ id: z.string() });

export const FeesUpdateBody = ApprovalFields.extend({
  baseDeliveryFee: z
    .object({
      express: z.number().int().nonnegative().optional(),
      standard: z.number().int().nonnegative().optional(),
      pickup: z.number().int().nonnegative().optional(),
      try_and_buy: z.number().int().nonnegative().optional(),
    })
    .optional(),
  surgeMultiplier: z.number().positive().max(10).optional(),
  tcsRateBp: z.number().int().nonnegative().max(10000).optional(),
  // When the new rate starts. Part of the approved payload, so it is explicit rather than "now".
  tcsEffectiveFrom: z.string().datetime().optional(),
  // TDS under 194-O: one dated row carries the whole rule. Both rates 0 switches it off from that date.
  tds: z
    .object({
      rateBp: z.number().int().min(0).max(10000),
      noPanRateBp: z.number().int().min(0).max(10000),
      thresholdPaise: z.number().int().nonnegative(),
      base: z.enum(['taxable', 'gross']),
      effectiveFrom: z.string().datetime(),
    })
    .optional(),
  // Who bears the GST on a platform-funded discount. Applies to orders placed after the change.
  couponGstMode: z.enum(['customer', 'platform']).optional(),
});

export const FeeOverrideBody = ApprovalFields.extend({
  platformFeeBp: z.number().int().min(0).max(10000),
  reason: z.string().trim().min(5).max(500),
});

export const PayoutCadenceOverrideBody = z.object({
  payoutCadenceDays: z.number().int().min(1).max(30),
  reason: z.string().trim().min(3).max(500),
});
