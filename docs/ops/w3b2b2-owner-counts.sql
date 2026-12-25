-- Wave 3b-2b-2 (restock items from the refund page): owner queries. Supabase SQL Editor, one block at a time, in the
-- order of the runbook. Every block only READS. The one script that changes anything is the migration (runbook step R2).

-- BLOCK 1 - before: is the database ready, and is this change not there yet?
-- Expected: sees_all_tenants = true, refund_page_wave_present = true, new_columns_present = 0, unknown_kinds = 0.
SELECT
  (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS sees_all_tenants,
  to_regclass('orders.order_refund_request_lines') IS NOT NULL AS refund_page_wave_present,
  (SELECT count(*) FROM information_schema.columns
   WHERE (table_schema = 'inventory' AND table_name = 'inventory_adjustments' AND column_name = 'refund_request_id')
      OR (table_schema = 'orders' AND table_name = 'order_refund_request_lines'
          AND column_name IN ('restock_item_id', 'restock_warehouse_id', 'restocked_quantity'))) AS new_columns_present,
  (SELECT count(*) FROM inventory.inventory_adjustments
   WHERE kind NOT IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return')) AS unknown_kinds,
  (SELECT count(*) FROM inventory.inventory_adjustments) AS history_rows;

-- BLOCK 2 - after the migration.
-- Expected: migration_ok = true, new_columns = 4, checks = 4, once_index = 1, ledger_index = 1.
SELECT
  c.n = 4 AND k.n = 4 AND o.n = 1 AND l.n = 1 AS migration_ok,
  c.n AS new_columns, k.n AS checks, o.n AS once_index, l.n AS ledger_index
FROM (SELECT count(*) n FROM information_schema.columns
      WHERE (table_schema = 'inventory' AND table_name = 'inventory_adjustments' AND column_name = 'refund_request_id')
         OR (table_schema = 'orders' AND table_name = 'order_refund_request_lines'
             AND column_name IN ('restock_item_id', 'restock_warehouse_id', 'restocked_quantity'))) c,
     (SELECT count(*) n FROM pg_constraint WHERE contype = 'c' AND convalidated
      AND ((conrelid = 'inventory.inventory_adjustments'::regclass
            AND (conname = 'inventory_adjustments_order_refund_check'
                 OR (conname = 'inventory_adjustments_kind_check' AND pg_get_constraintdef(oid) LIKE '%order\_refund%')))
        OR (conrelid = 'orders.order_refund_request_lines'::regclass
            AND conname IN ('order_refund_request_lines_restock_check', 'order_refund_request_lines_restocked_check')))) k,
     (SELECT count(*) n FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid
      WHERE i.indrelid = 'inventory.inventory_adjustments'::regclass AND i.indisvalid AND i.indisunique
      AND x.relname = 'inventory_adjustments_order_refund_once_idx') o,
     (SELECT count(*) n FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid
      WHERE i.indrelid = 'inventory.inventory_adjustments'::regclass AND i.indisvalid
      AND x.relname = 'inventory_adjustments_order_ledger_idx'
      AND pg_get_expr(i.indpred, i.indrelid) LIKE '%order\_refund%') l;

-- BLOCK 3 - any day after: something that must never happen. Expected: no rows. Any row goes to Opus.
-- "no result" = a paid refund that does not say what went back; "too many" = more units back than ever left that place.
SELECT 'no result' AS problem, q.tenant_id, q.order_id::text AS order_id, l.restock_item_id::text AS item_id, l.quantity AS units
FROM orders.order_refund_request_lines l
JOIN orders.order_refund_requests q ON q.id = l.request_id AND q.tenant_id = l.tenant_id
WHERE q.state = 'done' AND l.restock_item_id IS NOT NULL AND l.restocked_quantity IS NULL
UNION ALL
SELECT 'too many', a.tenant_id, a.order_ref, a.item_id::text, sum(a.delta)
FROM inventory.inventory_adjustments a
WHERE a.kind IN ('order_shipment', 'order_return', 'order_refund')
GROUP BY a.tenant_id, a.order_ref, a.item_id
HAVING sum(a.delta) > 0
LIMIT 200;

-- BLOCK 4 - any day after: refunded units staff asked back that the stock could not take. The order says it too.
-- Rows are not an error: someone checks that item's stock by hand.
SELECT q.tenant_id, o.order_number, i.name, l.quantity AS asked, l.restocked_quantity AS went_back, q.settled_at
FROM orders.order_refund_request_lines l
JOIN orders.order_refund_requests q ON q.id = l.request_id AND q.tenant_id = l.tenant_id
JOIN orders.orders o ON o.id = q.order_id AND o.tenant_id = q.tenant_id
JOIN orders.order_items i ON i.id = l.order_item_id AND i.tenant_id = l.tenant_id
WHERE q.state = 'done' AND l.restock_item_id IS NOT NULL AND l.restocked_quantity < l.quantity
ORDER BY q.settled_at DESC
LIMIT 200;

-- BLOCK 5 - ALWAYS before the API is ever moved back to 3b-2b-1: stock that refunds already put back, or are about to.
-- The older version does not count it, so a return could put the same units back again.
-- Expected: both 0. Otherwise the API must NOT go back.
SELECT
  (SELECT count(*) FROM inventory.inventory_adjustments WHERE kind = 'order_refund') AS refund_rows,
  (SELECT count(*) FROM orders.order_refund_request_lines l
   JOIN orders.order_refund_requests q ON q.id = l.request_id AND q.tenant_id = l.tenant_id
   WHERE q.state = 'open' AND l.restock_item_id IS NOT NULL) AS open_choices;
