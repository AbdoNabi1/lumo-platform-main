-- Wave 3b-2b-3 (each order line keeps its own discount): owner queries. Supabase SQL Editor, one block at a time.
-- Every block only READS. The migration itself is packages/db/prisma/schema/migrations/20261219000000_order_item_discounts.

-- BLOCK 1 - BEFORE the migration. Expected: sees_all_tenants = true, cancel_wave_present = true, new_columns_present = 0.
SELECT
  (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  to_regclass('orders.order_cancellations') IS NOT NULL AS cancel_wave_present,
  (SELECT count(*) FROM information_schema.columns
   WHERE table_schema = 'orders' AND table_name = 'order_items' AND column_name = 'discount_minor') AS new_columns_present;

-- BLOCK 2 - AFTER the migration. Expected: migration_ok = true, new_columns = 1, checks = 1, recorded_lines = 0.
SELECT
  c.n = 1 AND k.n = 1 AS migration_ok, c.n AS new_columns, k.n AS checks,
  (SELECT count(discount_minor) FROM orders.order_items) AS recorded_lines
FROM
  (SELECT count(*) AS n FROM information_schema.columns
   WHERE table_schema = 'orders' AND table_name = 'order_items' AND column_name = 'discount_minor'
     AND data_type = 'integer' AND is_nullable = 'YES') c,
  (SELECT count(*) AS n FROM pg_constraint
   WHERE conrelid = 'orders.order_items'::regclass AND conname = 'order_items_discount_check' AND convalidated) k;

-- BLOCK 3 - any day AFTER the release: orders with a discount whose lines do not add up to it. Expected: no rows.
SELECT o.tenant_id, o.order_number, o.created_at, (o.totals->>'discountMinor')::bigint AS order_discount,
  sum(i.discount_minor) AS lines_discount, count(*) AS lines, count(i.discount_minor) AS recorded
FROM orders.orders o
JOIN orders.order_items i ON i.order_id = o.id AND i.tenant_id = o.tenant_id
GROUP BY o.id, o.tenant_id, o.order_number, o.created_at, o.totals
HAVING count(i.discount_minor) > 0
  AND (count(i.discount_minor) <> count(*)
    OR sum(i.discount_minor) <> COALESCE((o.totals->>'discountMinor')::bigint, 0))
ORDER BY o.created_at DESC
LIMIT 200;

-- BLOCK 4 - a few days AFTER the release: of the last 7 days' discounted orders, how many recorded their lines.
-- Draft orders and orders made by an older API stay "shared": that is expected.
SELECT CASE WHEN x.recorded THEN 'recorded' ELSE 'shared' END AS lines, count(*) AS orders
FROM (SELECT o.id, bool_and(i.discount_minor IS NOT NULL) AS recorded
      FROM orders.orders o JOIN orders.order_items i ON i.order_id = o.id AND i.tenant_id = o.tenant_id
      WHERE o.created_at > now() - interval '7 days' AND COALESCE((o.totals->>'discountMinor')::bigint, 0) > 0
      GROUP BY o.id) x
GROUP BY x.recorded;
