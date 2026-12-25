-- Wave 3b-2b (the refund page): owner queries. Supabase SQL Editor, one block at a time, in the order of the runbook.
-- Every block only READS. The one script that changes anything is the migration itself (runbook step R2).

-- BLOCK 1 - before: is the database ready, and is this change not there yet?
-- Expected: sees_all_tenants = true, refund_money_wave_present = true, new_tables_present = 0.
SELECT
  (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'payments' AND table_name = 'refunds'
          AND column_name = 'sent_at') AS refund_money_wave_present,
  (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'orders'
   AND table_name IN ('order_refund_requests', 'order_refund_request_lines')) AS new_tables_present;

-- BLOCK 2 - after the migration. Expected: migration_ok = true, new_tables = 2, protected_tables = 2, policies = 2, checks = 9, indexes = 4.
SELECT
  t.n = 2 AND t.p = 2 AND p.n = 2 AND c.n = 9 AND f.n = 1 AND i.n = 4 AS migration_ok,
  t.n AS new_tables, t.p AS protected_tables, p.n AS policies, c.n AS checks, f.n AS links, i.n AS indexes
FROM (SELECT count(*) n, count(*) FILTER (WHERE relrowsecurity AND relforcerowsecurity) p FROM pg_class
      WHERE relnamespace = 'orders'::regnamespace AND relkind = 'r'
      AND relname IN ('order_refund_requests', 'order_refund_request_lines')) t,
     (SELECT count(*) n FROM pg_policies WHERE schemaname = 'orders' AND policyname = 'tenant_isolation'
      AND tablename IN ('order_refund_requests', 'order_refund_request_lines')) p,
     (SELECT count(*) n FROM pg_constraint WHERE contype = 'c' AND convalidated
      AND conname LIKE 'order\_refund\_request%' AND connamespace = 'orders'::regnamespace) c,
     (SELECT count(*) n FROM pg_constraint WHERE contype = 'f' AND conname = 'order_refund_request_lines_request_fkey'
      AND connamespace = 'orders'::regnamespace) f,
     (SELECT count(*) n FROM pg_indexes WHERE schemaname = 'orders'
      AND tablename IN ('order_refund_requests', 'order_refund_request_lines')) i;

-- BLOCK 3 - any day after: refunds whose choice is still waiting. "payment_says" pending = not confirmed, an admin settles it on the order.
-- Expected: no rows, or only rows with payment_says = pending. completed, failed or empty for over 10 minutes: send it to Opus.
SELECT q.tenant_id, o.order_number, q.amount_minor, q.currency, q.created_at,
       (SELECT r.status FROM payments.refunds r WHERE r.tenant_id = q.tenant_id AND r.idempotency_key = q.refund_key) AS payment_says,
       q.order_id, q.id AS request_id
FROM orders.order_refund_requests q JOIN orders.orders o ON o.id = q.order_id AND o.tenant_id = q.tenant_id
WHERE q.state = 'open'
ORDER BY q.created_at
LIMIT 200;

-- BLOCK 4 - any day after: money that was paid while its choice says something else.
-- Expected: no rows.
SELECT q.tenant_id, o.order_number, q.state, q.amount_minor, q.created_at, r.status AS payment_says, q.id AS request_id
FROM orders.order_refund_requests q
JOIN orders.orders o ON o.id = q.order_id AND o.tenant_id = q.tenant_id
JOIN payments.refunds r ON r.tenant_id = q.tenant_id AND r.idempotency_key = q.refund_key
WHERE r.status = 'completed' AND q.state <> 'done' AND q.created_at < (now() AT TIME ZONE 'UTC') - interval '10 minutes'
ORDER BY q.created_at DESC
LIMIT 200;

-- BLOCK 5 - ALWAYS before the API is ever moved back: units that were refunded before they shipped.
-- The old version does not know them: it would offer them for shipping again. Expected: no rows. With rows the API must NOT go back.
SELECT q.tenant_id, o.order_number, i.name, sum(l.quantity) AS refunded_not_shipped, q.order_id
FROM orders.order_refund_request_lines l
JOIN orders.order_refund_requests q ON q.id = l.request_id AND q.tenant_id = l.tenant_id
JOIN orders.orders o ON o.id = q.order_id AND o.tenant_id = q.tenant_id
JOIN orders.order_items i ON i.id = l.order_item_id AND i.tenant_id = l.tenant_id
WHERE l.source = 'unfulfilled' AND q.state IN ('open', 'done')
GROUP BY q.tenant_id, o.order_number, i.name, q.order_id
ORDER BY o.order_number DESC
LIMIT 200;
