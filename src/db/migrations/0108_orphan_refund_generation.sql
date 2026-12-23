-- An orphan's refund is stamped with a key so a lost response can be found again. After the gateway
-- reports that refund FAILED, the failed refund still sits under that key — a retry under the same key
-- would find it and report the failure again, forever. Each definitive failure now moves the orphan to
-- the next generation, and the key carries the generation, so a retry is a genuinely new refund.
ALTER TABLE "gateway_capture_orphans" ADD COLUMN "refund_generation" integer DEFAULT 0 NOT NULL;
