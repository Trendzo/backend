import type { promotions } from '@/db/schema/index.js';
import type {
  AppliedTo,
  DiscountType,
  Mechanism,
  PromotionConfig,
  Scope,
} from '../promotions/schemas.js';
import type { EnginePromotion } from './types.js';

/** The one place a `promotions` row becomes what the pricing engine evaluates. */
export function toEnginePromotion(
  p: typeof promotions.$inferSelect,
  extra: { voucherCodeId?: string | undefined } = {},
): EnginePromotion {
  return {
    id: p.id,
    mechanism: p.mechanism as Mechanism,
    discountType: p.discountType as DiscountType,
    appliedTo: p.appliedTo as AppliedTo,
    fundedBy: p.fundedBy,
    config: p.config as unknown as PromotionConfig,
    scope: p.scope as unknown as Scope,
    stackableWith: p.stackableWith,
    nonStackable: p.nonStackable,
    ...(extra.voucherCodeId !== undefined && { voucherCodeId: extra.voucherCodeId }),
  };
}
