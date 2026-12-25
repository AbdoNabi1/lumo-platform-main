-- Wave 3b-3a (cancel an order from its page): owner queries. Supabase SQL Editor, one block at a time, in the order of the
-- runbook. Every block only READS. The one script that changes anything is the migration (runbook step R2).

-- BLOCK 1 - before: is the database ready, and is this change not there yet?
-- Expected: sees_all_tenants = true, restock_wave_present = true, new_tables_present = 0.
SELECT
  (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'orders' AND table_name = 'order_refund_request_lines'
            AND column_name = 'restock_item_id') AS restock_wave_present,
  (SELECT count(*) FROM information_schema.tables
   WHERE table_schema = 'orders' AND table_name = 'order_cancellations') AS new_tables_present;

-- BLOCK 2 - after the migration.
-- Expected: migration_ok = true, new_columns = 8, checks = 2, protected_tables = 1, policies = 1, one_per_order = 1.
SELECT
  c.n = 8 AND k.n = 2 AND r.n = 1 AND p.n = 1 AND u.n = 1 AS migration_ok,
  c.n AS new_columns, k.n AS checks, r.n AS protected_tables, p.n AS policies, u.n AS one_per_order
FROM (SELECT count(*) n FROM information_schema.columns
      WHERE table_schema = 'orders' AND table_name = 'order_cancellations') c,
     (SELECT count(*) n FROM pg_constraint
      WHERE contype = 'c' AND convalidated AND conrelid = to_regclass('orders.order_cancellations')
        AND conname IN ('order_cancellations_reason_check', 'order_cancellations_note_length_check')) k,
     (SELECT count(*) n FROM pg_class
      WHERE oid = to_regclass('orders.order_cancellations') AND relrowsecurity AND relforcerowsecurity) r,
     (SELECT count(*) n FROM pg_policies
      WHERE schemaname = 'orders' AND tablename = 'order_cancellations' AND policyname = 'tenant_isolation'
        AND qual LIKE '%app.tenant_id%' AND with_check LIKE '%app.tenant_id%') p,
     (SELECT count(*) n FROM pg_constraint
      WHERE contype = 'p' AND conrelid = to_regclass('orders.order_cancellations')
        AND pg_get_constraintdef(oid) = 'PRIMARY KEY (tenant_id, order_id)') u;

-- BLOCK 3 - any day after: something that must never happen. Expected: no rows. Any row goes to Opus.
-- "not cancelled" = a cancellation was recorded and the order goes on; "still being prepared" = its parcel may still be
-- packed; "stock held" = its units did not go back on sale.
SELECT 'not cancelled' AS problem, c.tenant_id, o.order_number, c.created_at
FROM orders.order_cancellations c
JOIN orders.orders o ON o.id = c.order_id AND o.tenant_id = c.tenant_id
WHERE NOT EXISTS (SELECT 1 FROM orders.order_events e
                  WHERE e.order_id = c.order_id AND e.tenant_id = c.tenant_id AND e.type = 'cancelled')
UNION ALL
SELECT 'still being prepared', c.tenant_id, o.order_number, c.created_at
FROM orders.order_cancellations c
JOIN orders.orders o ON o.id = c.order_id AND o.tenant_id = c.tenant_id
WHERE EXISTS (SELECT 1 FROM fulfillment.fulfillment_orders f
              WHERE f.order_ref = c.order_id::text AND f.tenant_id = c.tenant_id
                AND f.status IN ('created', 'reservation_requested', 'confirmed', 'failed', 'picking_started',
                                 'picking_completed', 'packing_started', 'packing_completed', 'shipment_created',
                                 'tracking_assigned'))
UNION ALL
SELECT 'stock held', c.tenant_id, o.order_number, c.created_at
FROM orders.order_cancellations c
JOIN orders.orders o ON o.id = c.order_id AND o.tenant_id = c.tenant_id
WHERE EXISTS (SELECT 1 FROM inventory.reservations r
              WHERE r.reference = c.order_id::text AND r.tenant_id = c.tenant_id)
LIMIT 200;

-- BLOCK 4 - any day after: cancelled orders whose RECORDED money has not all gone back. Rows are not an error by themselves:
-- staff may have chosen "Refund later". It cannot show a payment that arrived after the cancellation; BLOCK 5 is for those.
SELECT i.tenant_id, o.order_number, i.provider, i.status AS payment, round(i.amount_minor / 100.0, 2) AS amount, i.currency,
  e.cancelled_at, c.order_id IS NOT NULL AS cancelled_from_page, c.reason
FROM payments.payment_intents i
JOIN orders.orders o ON o.id::text = i.order_ref AND o.tenant_id = i.tenant_id
JOIN (SELECT tenant_id, order_id, min(occurred_at) AS cancelled_at FROM orders.order_events
      WHERE type = 'cancelled' GROUP BY tenant_id, order_id) e ON e.order_id = o.id AND e.tenant_id = o.tenant_id
LEFT JOIN orders.order_cancellations c ON c.order_id = o.id AND c.tenant_id = o.tenant_id
WHERE i.status IN ('captured', 'partially_refunded')
ORDER BY e.cancelled_at DESC
LIMIT 200;

-- BLOCK 5 - any day, also BEFORE this release: cancelled orders whose customer had an online payment page open.
-- A payment made there after the cancellation is refused by the platform and recorded nowhere (fixed in wave 3b-3b), so no
-- query can say who paid. Look each `look_for` up in the provider's dashboard (Paymob: the order id). Paid there = return it
-- from that dashboard. No rows = nobody can be affected.
SELECT i.tenant_id, o.order_number, i.provider, i.psp_reference AS look_for, round(i.amount_minor / 100.0, 2) AS amount,
  i.currency, i.created_at AS opened_at, e.cancelled_at
FROM payments.payment_intents i
JOIN orders.orders o ON o.id::text = i.order_ref AND o.tenant_id = i.tenant_id
JOIN (SELECT tenant_id, order_id, min(occurred_at) AS cancelled_at FROM orders.order_events
      WHERE type = 'cancelled' GROUP BY tenant_id, order_id) e ON e.order_id = o.id AND e.tenant_id = o.tenant_id
WHERE i.provider NOT IN ('cod', 'manual') AND i.psp_reference IS NOT NULL
  AND i.status NOT IN ('captured', 'partially_refunded', 'refunded')
ORDER BY e.cancelled_at DESC
LIMIT 200;
