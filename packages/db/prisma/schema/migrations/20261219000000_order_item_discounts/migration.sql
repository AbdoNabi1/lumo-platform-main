-- Wave 3b-2b-3 - what discounts took off each order line.
-- Written by hand, NOT applied by the agent; the owner applies it to production BEFORE any API or worker that reads
-- the column.
-- Additive (MIGRATIONS.md section 1): one nullable column and its CHECK. No backfill (NULL = not recorded), no policy,
-- no GRANT.
SET row_security = off;
SET lock_timeout = '5s';

ALTER TABLE "orders"."order_items"
  ADD COLUMN "discount_minor" INTEGER,
  ADD CONSTRAINT "order_items_discount_check"
  CHECK ("discount_minor" IS NULL OR ("discount_minor" >= 0 AND "discount_minor" <= "unit_price_amount_minor"::bigint * "quantity"));

RESET lock_timeout;
RESET row_security;
