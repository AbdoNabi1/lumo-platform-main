-- =====================================================================================================================
-- Wave 3b-1b-3 (returns that put stock back) -- OWNER READ-ONLY QUERIES
--
-- Where to run:  Supabase SQL Editor, signed in as the owner.
-- What they do:  SELECT only. Nothing here writes, corrects or backfills anything.
-- How to run:    The SQL Editor shows only the result of the LAST statement of a run. Each numbered block below is ONE
--                statement: select that block alone, press Run, and send a screenshot of the result.
--                The runbook (w3b1b3-rollout-runbook.md) says when to run each block and what to do with the answer.
--
--   BLOCK 1  before anything        the earlier migrations are there, and this wave's is not yet
--   BLOCK 2  before the migration   sizes and baseline numbers
--   BLOCK 3  just before applying   is anyone using the two tables right now
--   BLOCK 4  after the migration    everything is there (also: "what state am I in?" if it stopped midway)
--   BLOCK 5  after the migration    the migration wrote no data  (run only after BLOCK 4 says migration_ok = true)
--   BLOCK 6  any time               refund decisions that Payments never completed  (LIST)
--   BLOCK 7  any time               shipments whose stock deduction has not been processed  (LIST)
--   BLOCK 8  after the release      stock put back never exceeds stock shipped  (LIST, expect no rows)
--   BLOCK 9  after the release      what was put back to stock, per return  (LIST; needed before any rollback)
-- =====================================================================================================================


-- =====================================================================================================================
-- BLOCK 1 -- BEFORE ANYTHING.  One row.  EXPECT: prerequisites_ok = true.
--   *_present = true           the two earlier waves are live in this database
--   new_columns_present = 0    none of this wave's five columns exists yet
--   new_objects_present = 0    none of this wave's constraints / indexes exists yet
-- =====================================================================================================================
WITH p AS (
  SELECT
    to_regclass('inventory.inventory_adjustments') IS NOT NULL AS ledger_table_present,
    to_regclass('returns.return_requests')        IS NOT NULL AS returns_table_present,
    to_regclass('orders.order_refunds')           IS NOT NULL AS refunds_20261212_present,
    (SELECT count(*) FROM information_schema.columns
      WHERE (table_schema, table_name, column_name) IN (
              ('inventory',   'inventory_adjustments', 'order_ref'),
              ('inventory',   'inventory_adjustments', 'fulfillment_order_id'),
              ('fulfillment', 'fulfillment_orders',    'manual_carrier_name'),
              ('fulfillment', 'fulfillment_orders',    'tracking_url'),
              ('fulfillment', 'fulfillment_orders',    'dispatched_at'))) = 5 AS shipment_columns_20261213_present,
    (SELECT count(*) FROM pg_constraint
      WHERE conrelid = to_regclass('inventory.inventory_adjustments')
        AND conname IN ('inventory_adjustments_kind_check', 'inventory_adjustments_order_shipment_check')
        AND convalidated
        AND pg_get_constraintdef(oid) LIKE '%order_shipment%') = 2 AS shipment_checks_20261213_present,
    (SELECT count(*) FROM pg_index x
       JOIN pg_class i     ON i.oid = x.indexrelid
       JOIN pg_namespace n ON n.oid = i.relnamespace
      WHERE (n.nspname, i.relname) IN (('inventory',   'inventory_adjustments_order_shipment_once_idx'),
                                       ('fulfillment', 'fulfillment_orders_dispatched_idx'))
        AND x.indisvalid AND x.indisready) = 2 AS shipment_indexes_20261213_present,
    (SELECT count(*) FROM information_schema.columns
      WHERE (table_schema, table_name, column_name) IN (
              ('inventory', 'inventory_adjustments', 'return_request_id'),
              ('returns',   'return_requests',       'submission_key'),
              ('returns',   'return_requests',       'submission_digest'),
              ('returns',   'return_requests',       'decision'),
              ('returns',   'return_requests',       'receipt_evidence'))) AS new_columns_present,
    (SELECT count(*) FROM pg_constraint
      WHERE conname IN ('inventory_adjustments_order_return_check', 'return_requests_submission_pair_check',
                        'return_requests_submission_key_len_check', 'return_requests_submission_digest_check'))
  + (SELECT count(*) FROM pg_class
      WHERE relname IN ('inventory_adjustments_order_return_once_idx', 'inventory_adjustments_order_ledger_idx',
                        'return_requests_submission_key_idx')) AS new_objects_present
)
SELECT p.*,
       COALESCE(ledger_table_present AND returns_table_present AND refunds_20261212_present
                AND shipment_columns_20261213_present AND shipment_checks_20261213_present
                AND shipment_indexes_20261213_present
                AND new_columns_present = 0 AND new_objects_present = 0, false) AS prerequisites_ok
  FROM p;


-- =====================================================================================================================
-- BLOCK 2 -- BEFORE THE MIGRATION (run only if BLOCK 1 said prerequisites_ok = true).  One row.  RECORD IT.
--   sees_all_tenants           EXPECT true. false = the numbers below may be falsely zero: stop.
--   bad_kinds                  EXPECT 0.    Otherwise the migration would fail: stop.
--   ledger_rows / _size,
--   return_rows / _size        any number: they decide how long the tables stay locked while the migration runs.
--   returns_by_status          information. Returns already accepted before this release never moved stock.
--   refund_decisions_open      refund decisions with no completed Payments refund. Not 0 -> run BLOCK 6.
--   shipments_waiting          shipments whose stock is not yet settled. Not 0 -> run BLOCK 7.
-- =====================================================================================================================
SELECT
  (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user)            AS sees_all_tenants,
  (SELECT count(*) FROM inventory.inventory_adjustments
    WHERE kind NOT IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment')) AS bad_kinds,
  (SELECT count(*) FROM inventory.inventory_adjustments)                                  AS ledger_rows,
  pg_size_pretty(pg_total_relation_size('inventory.inventory_adjustments'))               AS ledger_size,
  (SELECT count(*) FROM returns.return_requests)                                          AS return_rows,
  pg_size_pretty(pg_total_relation_size('returns.return_requests'))                       AS return_size,
  (SELECT jsonb_object_agg(status, n)
     FROM (SELECT status, count(*) AS n FROM returns.return_requests GROUP BY status) s)  AS returns_by_status,
  (SELECT count(*) FROM returns.return_requests rr
    WHERE rr.refund_decision->>'outcome' = 'refund'
      AND NOT EXISTS (SELECT 1 FROM payments.refunds r
                       WHERE r.tenant_id = rr.tenant_id
                         AND r.idempotency_key = rr.id::text || ':refund'
                         AND r.status = 'completed'))                                     AS refund_decisions_open,
  (SELECT count(*) FROM fulfillment.fulfillment_orders fo
    WHERE fo.dispatched_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM inventory.inventory_adjustments a
                       WHERE a.tenant_id = fo.tenant_id AND a.kind = 'order_shipment'
                         AND a.fulfillment_order_id = fo.id)
      AND NOT EXISTS (SELECT 1 FROM platform.inbox_processed_events p
                       WHERE p.consumer_group = 'inventory.shipment-commit.reconcile'
                         AND p.message_id = fo.id))                                       AS shipments_waiting;


-- =====================================================================================================================
-- BLOCK 3 -- JUST BEFORE APPLYING.  One row.  EXPECT: 0 and 0.
--   Not 0: wait one minute and run it again. Still not 0: do not apply; send the screenshot.
-- =====================================================================================================================
SELECT
  (SELECT count(*) FROM pg_locks l
    WHERE l.relation IN (to_regclass('inventory.inventory_adjustments'), to_regclass('returns.return_requests'))
      AND l.pid <> pg_backend_pid())                              AS others_using_the_two_tables,
  (SELECT count(*) FROM pg_stat_activity a
    WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()
      AND a.xact_start < now() - interval '30 seconds')           AS transactions_open_over_30s;


-- =====================================================================================================================
-- BLOCK 4 -- AFTER THE MIGRATION.  One row. Reads the catalog only, so it is safe to run in ANY state.
--   EXPECT: migration_ok = true, new_objects_found = 13.
--   new_objects_found = 0      nothing was applied (the script rolled back). See the runbook, step 8.
--   anything else              STOP, send the screenshot.
-- =====================================================================================================================
WITH idx AS (
  SELECT i.relname AS index_name, n.nspname || '.' || t.relname AS table_name,
         x.indisunique, x.indisvalid, x.indisready,
         (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
            FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum) AS key_columns,
         regexp_replace(pg_get_expr(x.indpred, x.indrelid), '[() ]|::text', '', 'g') AS predicate
    FROM pg_index x
    JOIN pg_class i     ON i.oid = x.indexrelid
    JOIN pg_class t     ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
), chk AS (
  SELECT c.conname, c.convalidated, regexp_replace(pg_get_constraintdef(c.oid), '\s+', ' ', 'g') AS def,
         n.nspname || '.' || t.relname AS table_name
    FROM pg_constraint c
    JOIN pg_class t     ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE c.contype = 'c'
), p AS (
  SELECT
    (SELECT count(*) FROM information_schema.columns
      WHERE (table_schema = 'inventory' AND table_name = 'inventory_adjustments'
             AND column_name = 'return_request_id' AND data_type = 'uuid' AND is_nullable = 'YES')
         OR (table_schema = 'returns' AND table_name = 'return_requests'
             AND column_name IN ('submission_key', 'submission_digest') AND data_type = 'text' AND is_nullable = 'YES')
         OR (table_schema = 'returns' AND table_name = 'return_requests'
             AND column_name IN ('decision', 'receipt_evidence') AND data_type = 'jsonb' AND is_nullable = 'NO'
             AND column_default = '''{}''::jsonb')) AS new_columns,
    EXISTS (SELECT 1 FROM chk
             WHERE table_name = 'inventory.inventory_adjustments' AND conname = 'inventory_adjustments_kind_check'
               AND convalidated
               AND def = 'CHECK ((kind = ANY (ARRAY[''receive''::text, ''adjust''::text, ''transfer_out''::text, ''transfer_in''::text, ''order_shipment''::text, ''order_return''::text])))') AS kind_check_has_order_return,
    EXISTS (SELECT 1 FROM chk
             WHERE table_name = 'inventory.inventory_adjustments' AND conname = 'inventory_adjustments_order_return_check'
               AND convalidated
               AND def LIKE '%order_return%' AND def LIKE '%fulfillment_order_id IS NULL%' AND def LIKE '%delta > 0%'
               AND def LIKE '%return_restock%' AND def LIKE '%[^[:space:]]%'
               AND def LIKE '%return_request_id IS NOT NULL%' AND def LIKE '%return_request_id IS NULL%') AS order_return_check_ok,
    (SELECT count(*) FROM chk
      WHERE table_name = 'returns.return_requests' AND convalidated
        AND ((conname = 'return_requests_submission_pair_check'
              AND def LIKE '%submission_key IS NULL%' AND def LIKE '%submission_digest IS NULL%')
          OR (conname = 'return_requests_submission_key_len_check'
              AND def LIKE '%length(submission_key)%' AND def LIKE '%200%')
          OR (conname = 'return_requests_submission_digest_check' AND def LIKE '%[0-9a-f]{64}%'))) AS return_checks,
    EXISTS (SELECT 1 FROM idx WHERE index_name = 'inventory_adjustments_order_return_once_idx'
              AND table_name = 'inventory.inventory_adjustments' AND indisunique AND indisvalid AND indisready
              AND key_columns = 'tenant_id,return_request_id,item_id'
              AND predicate = 'kind=''order_return''') AS order_return_once_index_ok,
    EXISTS (SELECT 1 FROM idx WHERE index_name = 'inventory_adjustments_order_ledger_idx'
              AND table_name = 'inventory.inventory_adjustments' AND NOT indisunique AND indisvalid AND indisready
              AND key_columns = 'tenant_id,order_ref,item_id'
              AND predicate = 'kind=ANYARRAY[''order_shipment'',''order_return'']') AS order_ledger_index_ok,
    EXISTS (SELECT 1 FROM idx WHERE index_name = 'return_requests_submission_key_idx'
              AND table_name = 'returns.return_requests' AND indisunique AND indisvalid AND indisready
              AND key_columns = 'tenant_id,submission_key'
              AND predicate = 'submission_keyISNOTNULL') AS submission_key_index_ok,
    (EXISTS (SELECT 1 FROM chk WHERE table_name = 'inventory.inventory_adjustments'
               AND conname = 'inventory_adjustments_order_shipment_check' AND convalidated)
     AND EXISTS (SELECT 1 FROM idx WHERE index_name = 'inventory_adjustments_order_shipment_once_idx'
               AND indisunique AND indisvalid AND indisready AND predicate = 'kind=''order_shipment''')
     AND EXISTS (SELECT 1 FROM idx WHERE index_name = 'fulfillment_orders_dispatched_idx'
               AND indisvalid AND indisready)) AS shipment_objects_preserved,
    (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname, c.relname) IN (('inventory', 'inventory_adjustments'), ('returns', 'return_requests'))
        AND c.relrowsecurity AND c.relforcerowsecurity) = 2 AS row_security_forced_on_both,
    ((SELECT count(*) FROM pg_policies
       WHERE (schemaname, tablename) IN (('inventory', 'inventory_adjustments'), ('returns', 'return_requests'))) = 2
     AND (SELECT count(*) FROM pg_policies
           WHERE (schemaname, tablename) IN (('inventory', 'inventory_adjustments'), ('returns', 'return_requests'))
             AND policyname = 'tenant_isolation' AND cmd = 'ALL'
             AND qual LIKE '%tenant_id%app.tenant_id%'
             AND with_check LIKE '%tenant_id%app.tenant_id%') = 2) AS tenant_policies_ok
)
SELECT p.*,
       new_columns + return_checks
       + order_return_check_ok::int + order_return_once_index_ok::int + order_ledger_index_ok::int
       + submission_key_index_ok::int + kind_check_has_order_return::int AS new_objects_found,
       COALESCE(new_columns = 5 AND kind_check_has_order_return AND order_return_check_ok AND return_checks = 3
                AND order_return_once_index_ok AND order_ledger_index_ok AND submission_key_index_ok
                AND shipment_objects_preserved AND row_security_forced_on_both AND tenant_policies_ok,
                false) AS migration_ok
  FROM p;


-- =====================================================================================================================
-- BLOCK 5 -- AFTER BLOCK 4 said migration_ok = true, and BEFORE the new API is deployed.  One row.  EXPECT: all 0.
--   (After the release these numbers grow with real use; that is normal then.)
-- =====================================================================================================================
SELECT
  (SELECT count(*) FROM inventory.inventory_adjustments
    WHERE kind = 'order_return' OR return_request_id IS NOT NULL)                    AS stock_return_rows,
  (SELECT count(*) FROM returns.return_requests
    WHERE submission_key IS NOT NULL OR submission_digest IS NOT NULL
       OR decision <> '{}'::jsonb OR receipt_evidence <> '{}'::jsonb)                AS returns_with_new_data;


-- =====================================================================================================================
-- BLOCK 6 -- LIST: refund decisions with no completed Payments refund under the return's own key.
--   Read the runbook, "A refund decision with no confirmed money". NEVER send a refund again from this list.
--   payments_state:
--     no_record   Payments has nothing under this return's key (it may still have been paid by hand or in cash)
--     pending     Payments started and never finished: check the payment provider's own dashboard
--     failed      Payments recorded a failure
--   other_completed_refunds_on_order > 0 : someone already refunded this order another way. Check before anything.
--   A row only a few minutes old may simply still be in progress.
-- =====================================================================================================================
SELECT rr.tenant_id,
       rr.order_ref,
       rr.id                               AS return_id,
       rr.status                           AS return_status,
       rr.refund_decision->>'amountMinor'  AS amount_in_smallest_unit,
       rr.refund_decision->>'currency'     AS currency,
       rr.updated_at                       AS return_last_changed,
       COALESCE(r.status, 'no_record')     AS payments_state,
       (SELECT count(*)
          FROM payments.payment_intents pi
          JOIN payments.refunds x ON x.intent_id = pi.id AND x.tenant_id = pi.tenant_id
         WHERE pi.tenant_id = rr.tenant_id
           AND lower(btrim(pi.order_ref)) = lower(btrim(rr.order_ref))
           AND x.status = 'completed'
           AND x.idempotency_key IS DISTINCT FROM rr.id::text || ':refund') AS other_completed_refunds_on_order
  FROM returns.return_requests rr
  LEFT JOIN payments.refunds r
         ON r.tenant_id = rr.tenant_id AND r.idempotency_key = rr.id::text || ':refund'
 WHERE rr.refund_decision->>'outcome' = 'refund'
   AND COALESCE(r.status, '') <> 'completed'
 ORDER BY rr.updated_at;


-- =====================================================================================================================
-- BLOCK 7 -- LIST: dispatched shipments whose stock deduction is not processed. While a row is here, restock is refused
--   for the items that shipment could contain. A row younger than about 15 minutes is normal (the worker sweeps every
--   10 minutes by default). Older rows: see the runbook, "A shipment that never finishes".
-- =====================================================================================================================
SELECT fo.tenant_id, fo.order_ref, fo.id AS fulfilment_id, fo.status, fo.dispatched_at,
       (now() AT TIME ZONE 'UTC') - fo.dispatched_at AS waiting_for
  FROM fulfillment.fulfillment_orders fo
 WHERE fo.dispatched_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM inventory.inventory_adjustments a
                    WHERE a.tenant_id = fo.tenant_id AND a.kind = 'order_shipment' AND a.fulfillment_order_id = fo.id)
   AND NOT EXISTS (SELECT 1 FROM platform.inbox_processed_events p
                    WHERE p.consumer_group = 'inventory.shipment-commit.reconcile' AND p.message_id = fo.id)
 ORDER BY fo.dispatched_at;


-- =====================================================================================================================
-- BLOCK 8 -- AFTER THE RELEASE.  LIST.  EXPECT: no rows.
--   A row means more units were put back than were ever shipped for that order and stock item: stop returns, report.
-- =====================================================================================================================
SELECT tenant_id,
       lower(btrim(order_ref)) AS order_ref,
       item_id,
       COALESCE(-sum(delta) FILTER (WHERE kind = 'order_shipment'), 0) AS units_shipped,
       COALESCE(sum(delta)  FILTER (WHERE kind = 'order_return'), 0)   AS units_put_back
  FROM inventory.inventory_adjustments
 WHERE kind IN ('order_shipment', 'order_return')
 GROUP BY 1, 2, 3
HAVING COALESCE(sum(delta) FILTER (WHERE kind = 'order_return'), 0)
     > COALESCE(-sum(delta) FILTER (WHERE kind = 'order_shipment'), 0);


-- =====================================================================================================================
-- BLOCK 9 -- AFTER THE RELEASE.  LIST of stock put back, per return.  No rows = nothing has been restocked yet.
--   return_status must never be empty, and never one of: requested, approved, rejected, rma_generated,
--   package_received, inspection_completed.
-- =====================================================================================================================
SELECT a.tenant_id,
       a.order_ref,
       a.return_request_id,
       rr.status           AS return_status,
       sum(a.delta)        AS units_put_back,
       min(a.created_at)   AS first_put_back
  FROM inventory.inventory_adjustments a
  LEFT JOIN returns.return_requests rr ON rr.id = a.return_request_id AND rr.tenant_id = a.tenant_id
 WHERE a.kind = 'order_return'
 GROUP BY a.tenant_id, a.order_ref, a.return_request_id, rr.status
 ORDER BY first_put_back;
