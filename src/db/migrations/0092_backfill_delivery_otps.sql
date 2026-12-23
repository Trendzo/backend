-- 0092: give every still-open door-delivery order a real delivery OTP.
--
-- Delivery used to accept ANY value for an order with no stored OTP ("legacy, minted before
-- delivery OTPs existed"). That bypass is removed in code, so those orders need a real code
-- or they could never be delivered. Same format as the placement-time generator
-- (shared/orders/pickup-code.ts): 6 digits. gen_random_uuid() is cryptographically random.
--
-- Only orders that can still be delivered are touched: pickup orders never carry one (CHECK
-- orders_delivery_otp_method_guard) and finished orders must not change. Re-running is a no-op.
UPDATE "orders"
SET "delivery_otp" = lpad(
  (('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint % 1000000)::text,
  6,
  '0'
)
WHERE "delivery_otp" IS NULL
  AND "delivery_method" <> 'pickup'
  AND "status" NOT IN ('delivered', 'closed', 'cancelled', 'payment_failed');
