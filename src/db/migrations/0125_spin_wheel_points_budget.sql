-- 0125 (Phase 7): a spin wheel can cap the loyalty points it pays out in total.
ALTER TABLE "spin_wheels" ADD COLUMN "points_budget" integer;
