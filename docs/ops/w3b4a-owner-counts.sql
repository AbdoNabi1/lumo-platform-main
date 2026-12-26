-- Wave 3b-4a (edit an unpaid cash order): owner queries. Supabase SQL Editor, one block at a time.
-- Every block only READS. The migration itself is packages/db/prisma/schema/migrations/20261220000000_order_edits.

-- BLOCK 1 - BEFORE the migration. Expected: sees_all_tenants = true, line_discount_wave_present = true, new_tables_present = 0.
SELECT
  (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'orders' AND table_name = 'order_items' AND column_name = 'discount_minor') AS line_discount_wave_present,
  (SELECT count(*) FROM information_schema.tables
   WHERE table_schema = 'orders' AND table_name = 'order_edits') AS new_tables_present;

-- BLOCK 2 - AFTER the migration.
-- Expected: migration_ok = true, new_columns = 8, checks = 3, protected_tables = 1, policies = 1, indexes = 2.
SELECT
  c.n = 8 AND k.n = 3 AND r.n = 1 AND p.n = 1 AND x.n = 2 AS migration_ok,
  c.n AS new_columns, k.n AS checks, r.n AS protected_tables, p.n AS policies, x.n AS indexes
FROM (SELECT count(*) n FROM information_schema.columns
      WHERE table_schema = 'orders' AND table_name = 'order_edits') c,
     (SELECT count(*) n FROM pg_constraint
      WHERE contype = 'c' AND convalidated AND conrelid = to_regclass('orders.order_edits')
        AND conname IN ('order_edits_reason_length_check', 'order_edits_before_object_check', 'order_edits_after_object_check')) k,
     (SELECT count(*) n FROM pg_class
      WHERE oid = to_regclass('orders.order_edits') AND relrowsecurity AND relforcerowsecurity) r,
     (SELECT count(*) n FROM pg_policies
      WHERE schemaname = 'orders' AND tablename = 'order_edits' AND policyname = 'tenant_isolation'
        AND qual LIKE '%app.tenant_id%' AND with_check LIKE '%app.tenant_id%') p,
     (SELECT count(*) n FROM pg_indexes
      WHERE schemaname = 'orders' AND tablename = 'order_edits'
        AND indexname IN ('order_edits_pkey', 'order_edits_tenant_order_idx')) x;

-- BLOCK 3 - any day AFTER the release: something that must never happen to an edited order. Expected: no rows. Any row goes to Opus.
-- "cash differs" = the courier or the shop would be asked for another sum than the order's total; "lines differ" = the lines do not
-- add up to the order; "too much held" = more units are held for the order than it has.
WITH edited AS (
  SELECT o.id, o.tenant_id, o.order_number, o.totals, max(e.created_at) AS last_edit
  FROM orders.order_edits e
  JOIN orders.orders o ON o.id = e.order_id AND o.tenant_id = e.tenant_id
  GROUP BY o.id, o.tenant_id, o.order_number, o.totals)
SELECT 'cash differs' AS problem, d.tenant_id, d.order_number, d.last_edit
FROM edited d
JOIN payments.payment_intents i ON i.order_ref = d.id::text AND i.tenant_id = d.tenant_id
WHERE i.provider = 'cod' AND i.amount_minor <> (d.totals->>'totalMinor')::bigint
UNION ALL
SELECT 'lines differ', d.tenant_id, d.order_number, d.last_edit
FROM edited d
WHERE (SELECT sum(l.unit_price_amount_minor::bigint * l.quantity) FROM orders.order_items l
       WHERE l.order_id = d.id AND l.tenant_id = d.tenant_id) IS DISTINCT FROM (d.totals->>'subtotalMinor')::bigint
UNION ALL
SELECT 'too much held', d.tenant_id, d.order_number, d.last_edit
FROM edited d
WHERE (SELECT coalesce(sum(r.quantity), 0) FROM inventory.reservations r
       WHERE r.reference = d.id::text AND r.tenant_id = d.tenant_id)
    > (SELECT coalesce(sum(l.quantity), 0) FROM orders.order_items l
       WHERE l.order_id = d.id AND l.tenant_id = d.tenant_id)
LIMIT 200;

-- BLOCK 4 - any day AFTER the release: the edits themselves, newest first. For information.
SELECT e.created_at, e.tenant_id, o.order_number,
  round((e.before->>'totalMinor')::bigint / 100.0, 2) AS total_before,
  round((e.after->>'totalMinor')::bigint / 100.0, 2) AS total_after, e.reason
FROM orders.order_edits e
JOIN orders.orders o ON o.id = e.order_id AND o.tenant_id = e.tenant_id
ORDER BY e.created_at DESC
LIMIT 50;
