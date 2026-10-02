import { z } from 'zod';

export const OrderStatusEnum = z.enum([
  'pending',
  'confirmed',
  'routing',
  'accepted',
  'packed',
  'picked_up',
  'out_for_delivery',
  'at_door',
  'undelivered',
  'returning_to_store',
  'returned_to_store',
  'delivered',
  'cancelled',
  'payment_failed',
  'closed',
]);

export const IdParam = z.object({ id: z.string() });

export const ListQuery = z.object({
  status: OrderStatusEnum.optional(),
  statusIn: z.string().optional(),
  limit: z.coerce.number().int().positive().max(200).default(50),
});

export const PickupHandoverBody = z.object({
  pickupCode: z.string().trim().min(4).max(16),
});

export const HandoverBody = z
  .object({
    // In-house handover: the code the agent reads off their app, verified against the
    // order's minted `agentHandoffCode`. Required once an agent has been assigned.
    handoffCode: z.string().trim().min(4).max(16).optional(),
    // External-courier fallback (no account, no app) — hand over directly with a
    // free-text name/phone snapshot and no code.
    agentName: z.string().trim().min(1).max(120).optional(),
    agentPhone: z.string().trim().min(1).max(20).optional(),
  })
  .default({});

/**
 * `otp` is REQUIRED and the whole body no longer `.default({})`, so an empty POST is a
 * 400. This route could previously mark ANY packed order delivered with no proof of
 * handover whatsoever — no OTP, no pickup code, not even a photo.
 */
export const MarkDeliveredBody = z.object({
  otp: z.string().trim().min(4).max(8),
  note: z.string().trim().max(500).optional(),
  proofPhotoUrl: z.string().url().optional(),
});

export const MarkUndeliveredBody = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const RequestCancelBody = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const DoorExtendBody = z.object({
  reason: z.string().trim().min(3).max(300).default('one_time_extension'),
});

export const DoorCloseBody = z.object({
  items: z
    .array(
      z.object({
        orderItemId: z.string().min(1),
        decision: z.enum(['kept', 'returned', 'refused', 'return_rejected']),
        reason: z.string().trim().max(500).optional(),
        photos: z.array(z.string().url()).optional(),
      }),
    )
    .min(1),
});
