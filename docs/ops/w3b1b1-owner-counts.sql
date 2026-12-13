-- =====================================================================================================================
-- Wave 3b-1b-1 (stock leaves On hand when a fulfilment is dispatched) — OWNER READ-ONLY QUERIES
--
-- Where to run:  Supabase SQL Editor, as the owner (superuser: row-level security does not hide any tenant's rows).
-- What they do:  SELECT only. Nothing here writes, locks for long, or corrects anything. No automatic correction,
--                backfill or inference of "an email was delivered" follows from any count below.
-- How to run:    The SQL Editor shows ONLY the result of the LAST statement of a run. Run each numbered block on its own
--                (select it, then Run), and paste each result into the release record (progress.md / PR).
--
--   P1   BEFORE the migration  — the schema must be exactly the OLD one.                          (blocks 1.1 - 1.4)
--   P2   AFTER the migration, BEFORE merge/deploy — a HARD GATE: every new object is in place.       (blocks 2.1 - 2.6)
--   O-6  tenant coverage — BEFORE merge: every tenant that owns fulfilments is reachable by the reconciler. (3.1 - 3.4)
--   P3   owner counts, per tenant — run BEFORE the cutover and again AFTER it.                       (blocks 4.1 - 4.6)
--
-- Caveats (printed here because they change how a result must be read):
--  * Cancellation is DERIVED from orders.order_events (there is no status column): an order that was both shipped and
--    cancelled lands in `cancelled_order_hold`.
--  * `e.order_id::text` defeats the (order_id, occurred_at) index. Acceptable for a one-off owner query.
--  * An old relay that marked an unrouted dispatch row `published` is invisible to the `outbox_pending` counts. That is
--    exactly the case the reconciler repairs - and ONLY while the order's reservation still exists.
--  * "Acknowledged" is read from two different witnesses and they are NEVER mixed up:
--      - the RECONCILE marker: platform.inbox_processed_events (consumer_group 'inventory.shipment-commit.reconcile')
--        keyed by the FULFILMENT UUID itself (message_id = fulfillment_orders.id) - durable evidence;
--      - the LIVE marker: consumer_group 'inventory.shipment-commit' keyed by the EVENT UUID. A live event id is NOT the
--        fulfilment id; it is found only through the outbox row (platform.outbox.id = event id, platform.outbox.key =
--        fulfilment id as text, same tenant, topic = the dispatch topic). Once outbox retention prunes that row the live
--        acknowledgement can no longer be proven, and such a fulfilment is `acknowledgement_unknown` (NOT "pending").
--  * Anomalies are listed, never "fixed". Zero-effect, not_reserved, ambiguous and shortfall outcomes are legitimate
--    acknowledged outcomes: a marked fulfilment without a ledger row is a diagnostic CANDIDATE, not proof of failure.
-- =====================================================================================================================


-- =====================================================================================================================
-- P1 - PRE-MIGRATION. Do NOT use _prisma_migrations as the source of truth: manual applications are unrecorded.
-- =====================================================================================================================

-- 1.1  both prerequisite tables exist                                        EXPECT: both columns non-null
SELECT to_regclass('inventory.inventory_adjustments') AS ledger,
       to_regclass('orders.order_refunds')            AS refunds;

-- 1.2  no ledger row of the new kind can exist yet                           EXPECT: bad_kinds = 0
SELECT count(*) AS bad_kinds
  FROM inventory.inventory_adjustments
 WHERE kind NOT IN ('receive', 'adjust', 'transfer_out', 'transfer_in');

-- 1.3  NONE of the five new columns exists yet (exact schema/table/column pairs)   EXPECT: 0 rows
SELECT table_schema, table_name, column_name
  FROM information_schema.columns
 WHERE (table_schema, table_name, column_name) IN (
         ('inventory',   'inventory_adjustments', 'order_ref'),
         ('inventory',   'inventory_adjustments', 'fulfillment_order_id'),
         ('fulfillment', 'fulfillment_orders',    'manual_carrier_name'),
         ('fulfillment', 'fulfillment_orders',    'tracking_url'),
         ('fulfillment', 'fulfillment_orders',    'dispatched_at'))
 ORDER BY 1, 2, 3;

-- 1.4  sizes the index build on fulfillment_orders (a plain CREATE INDEX takes a short write lock): record it, and
--      apply the migration in a quiet window.                                 EXPECT: any number; RECORD IT
SELECT count(*) AS fulfilments FROM fulfillment.fulfillment_orders;


-- =====================================================================================================================
-- P2 - POST-MIGRATION, BEFORE MERGE / DEPLOY. A hard gate: an unmigrated database breaks fulfilment and history READS
-- of the new API, not only its writes. Covers EVERY new object. All of 2.1 - 2.6 must match EXPECT.
-- =====================================================================================================================

-- 2.1  the five new columns (same exact pairs as 1.3)                        EXPECT: 5 rows
SELECT table_schema, table_name, column_name, data_type, is_nullable
  FROM information_schema.columns
 WHERE (table_schema, table_name, column_name) IN (
         ('inventory',   'inventory_adjustments', 'order_ref'),
         ('inventory',   'inventory_adjustments', 'fulfillment_order_id'),
         ('fulfillment', 'fulfillment_orders',    'manual_carrier_name'),
         ('fulfillment', 'fulfillment_orders',    'tracking_url'),
         ('fulfillment', 'fulfillment_orders',    'dispatched_at'))
 ORDER BY 1, 2, 3;

-- 2.2  both CHECK constraints, on THE LEDGER TABLE, validated
--      EXPECT: 2 rows, convalidated = t, the kind check lists 'order_shipment', the order_shipment check requires
--      order_ref IS NOT NULL, fulfillment_order_id IS NOT NULL and delta < 0
SELECT c.conname, c.convalidated, pg_get_constraintdef(c.oid) AS definition
  FROM pg_constraint c
  JOIN pg_class t     ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE n.nspname = 'inventory' AND t.relname = 'inventory_adjustments'
   AND c.conname IN ('inventory_adjustments_kind_check', 'inventory_adjustments_order_shipment_check')
 ORDER BY c.conname;

-- 2.3  both indexes usable, on the right tables
--      EXPECT: 2 rows, indisvalid = t, indisready = t; the ledger index is UNIQUE with key
--      (tenant_id, fulfillment_order_id, item_id) and WHERE kind = 'order_shipment'; the fulfilment index has key
--      (tenant_id, dispatched_at, id) and WHERE dispatched_at IS NOT NULL
SELECT n.nspname AS schema_name, t.relname AS table_name, i.relname AS index_name,
       x.indisunique, x.indisvalid, x.indisready, pg_get_indexdef(i.oid) AS definition
  FROM pg_index x
  JOIN pg_class i     ON i.oid = x.indexrelid
  JOIN pg_class t     ON t.oid = x.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE i.relname IN ('inventory_adjustments_order_shipment_once_idx', 'fulfillment_orders_dispatched_idx')
 ORDER BY i.relname;

-- 2.4  row-level security unchanged                                          EXPECT: relrowsecurity = t AND relforcerowsecurity = t on both
SELECT n.nspname AS schema_name, c.relname, c.relrowsecurity, c.relforcerowsecurity
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE (n.nspname, c.relname) IN (('inventory', 'inventory_adjustments'), ('fulfillment', 'fulfillment_orders'))
 ORDER BY 1, 2;

-- 2.5  no extra policy                                                       EXPECT: exactly tenant_isolation x2; shipment_commit_sweep_read must NOT exist
SELECT schemaname, tablename, policyname, cmd
  FROM pg_policies
 WHERE (schemaname, tablename) IN (('inventory', 'inventory_adjustments'), ('fulfillment', 'fulfillment_orders'))
 ORDER BY 1, 2, 3;

-- 2.6  the migration wrote nothing                                           EXPECT: shipment_rows = 0 AND marked = 0
SELECT (SELECT count(*) FROM inventory.inventory_adjustments WHERE kind = 'order_shipment') AS shipment_rows,
       (SELECT count(*) FROM fulfillment.fulfillment_orders  WHERE dispatched_at IS NOT NULL) AS marked;


-- =====================================================================================================================
-- O-6 - TENANT COVERAGE. Run BEFORE merge, as the owner (no row-level security here), AFTER P2 (it reads dispatched_at).
--
-- The reconciler can only visit tenants it can discover:
--   * TENANT_MODE=multi  -> the rows of tenancy.tenants whose OWN tenant_id is the platform scope (TENANT_DEFAULT_ID),
--                           read exactly as the worker reads them (suspended and cancelled rows INCLUDED), plus the
--                           platform tenant itself once per directory cycle;
--   * TENANT_MODE=single -> exactly the one configured tenant (TENANT_DEFAULT_ID).
-- A fulfilment whose tenant_id is not discoverable is never reconciled. Both sides are compared as TEXT
-- (fulfillment.fulfillment_orders.tenant_id is TEXT; tenancy.tenants.id is UUID).
--
-- BEFORE running: read TENANT_MODE and TENANT_DEFAULT_ID from the Railway variables of the WORKER service and paste the
-- id in place of REPLACE_WITH_TENANT_DEFAULT_ID in each block below. Never guess it.
--   TENANT_MODE=multi  -> run 3.1, 3.2, 3.3.   EXPECT 3.1: uncovered_tenants = 0.  Non-zero BLOCKS the release.
--   TENANT_MODE=single -> run 3.4.             EXPECT:      other_tenants = 0.    Non-zero BLOCKS the release.
-- A non-zero result is not corrected here: Opus changes the discovery before anything is merged.
-- =====================================================================================================================

-- 3.1  multi mode: tenants owning fulfilments that the reconciler would never visit        EXPECT: uncovered_tenants = 0
WITH params AS (SELECT 'REPLACE_WITH_TENANT_DEFAULT_ID'::text AS platform_tenant_id),
directory AS (
  SELECT t.id::text AS tenant_id
    FROM tenancy.tenants t, params p
   WHERE t.tenant_id = p.platform_tenant_id
),
owners AS (
  SELECT fo.tenant_id::text AS tenant_id,
         count(*)                                       AS fulfilments,
         count(*) FILTER (WHERE fo.dispatched_at IS NOT NULL) AS marked
    FROM fulfillment.fulfillment_orders fo
   GROUP BY 1
)
SELECT count(*)                                                                            AS fulfilment_tenants,
       count(*) FILTER (WHERE d.tenant_id IS NOT NULL)                                     AS in_directory,
       count(*) FILTER (WHERE d.tenant_id IS NULL AND o.tenant_id = p.platform_tenant_id)  AS covered_by_platform_visit_only,
       count(*) FILTER (WHERE d.tenant_id IS NULL AND o.tenant_id <> p.platform_tenant_id) AS uncovered_tenants
  FROM owners o
  CROSS JOIN params p
  LEFT JOIN directory d ON d.tenant_id = o.tenant_id;

-- 3.2  multi mode: WHICH tenants are uncovered (empty = fine)                              EXPECT: 0 rows
WITH params AS (SELECT 'REPLACE_WITH_TENANT_DEFAULT_ID'::text AS platform_tenant_id),
directory AS (
  SELECT t.id::text AS tenant_id
    FROM tenancy.tenants t, params p
   WHERE t.tenant_id = p.platform_tenant_id
)
SELECT fo.tenant_id,
       count(*)                                             AS fulfilments,
       count(*) FILTER (WHERE fo.dispatched_at IS NOT NULL) AS marked
  FROM fulfillment.fulfillment_orders fo
 WHERE fo.tenant_id::text NOT IN (SELECT tenant_id FROM directory)
   AND fo.tenant_id::text <> (SELECT platform_tenant_id FROM params)
 GROUP BY fo.tenant_id
 ORDER BY fulfilments DESC;

-- 3.3  multi mode: the directory the worker would page, by status (suspended / cancelled are visited too), reported
--      separately from the platform scope itself
WITH params AS (SELECT 'REPLACE_WITH_TENANT_DEFAULT_ID'::text AS platform_tenant_id)
SELECT t.status,
       count(*)                                                       AS directory_rows,
       count(*) FILTER (WHERE t.id::text = p.platform_tenant_id)      AS is_the_platform_scope_itself
  FROM tenancy.tenants t, params p
 WHERE t.tenant_id = p.platform_tenant_id
 GROUP BY t.status
 ORDER BY t.status;

-- 3.4  single mode: fulfilments of tenants OTHER than the configured one are never visited  EXPECT: other_tenants = 0
WITH params AS (SELECT 'REPLACE_WITH_TENANT_DEFAULT_ID'::text AS platform_tenant_id)
SELECT count(DISTINCT fo.tenant_id) AS other_tenants,
       count(*)                     AS their_fulfilments
  FROM fulfillment.fulfillment_orders fo, params p
 WHERE fo.tenant_id::text <> p.platform_tenant_id;


-- =====================================================================================================================
-- P3 - OWNER COUNTS, per tenant. Run BEFORE the cutover and again AFTER it; compare. Nothing is corrected automatically.
-- =====================================================================================================================

-- 4.1  reservations still held, by bucket.  Held reservation ROWS / UNITS / distinct ORDERS.
--      Buckets (first match wins):
--        cancelled_order_hold          the order was cancelled (per order_events), shipped or not
--        pre_cutover_drift             shipped by OLD code (no dispatched_at): reported, never auto-corrected
--        new_committed_remainder       marked, ledger row exists: the reservation left after a partial / shortfall commit
--        new_acknowledged_anomaly      marked, no ledger row, ACKNOWLEDGED (reconcile marker, or live marker proven through
--                                      the outbox witness): not_reserved / ambiguous / zero-effect
--        new_pending_proven            marked, no ledger row, its dispatch outbox row is still PENDING: proven in flight
--        new_published_without_ack     marked, no ledger row, outbox row published but NO live marker: an old relay may
--                                      have discarded it - the reconciler repairs this one (while the reservation lasts)
--        new_acknowledgement_unknown   marked, no ledger row, no reconcile marker and the outbox witness is gone (pruned):
--                                      NOT proven pending, NOT proven acknowledged
--        ambiguous_closed              closed with no evidence either way (no dispatched_at, no delivered_at, no tracking)
--        ordinary_unshipped_hold       everything else: a normal reservation
WITH f AS (   -- one row per order: how its fulfilments look (several fulfilments never multiply a reservation)
  SELECT fo.tenant_id, fo.order_ref,
         bool_or(fo.status IN ('shipment_dispatched', 'in_transit', 'out_for_delivery', 'delivered', 'delivery_failed', 'returned')
              OR (fo.status = 'closed' AND (fo.dispatched_at IS NOT NULL OR fo.delivered_at IS NOT NULL OR fo.tracking_number IS NOT NULL))) AS shipped,
         bool_or(fo.dispatched_at IS NOT NULL) AS marked,
         bool_or(fo.status = 'closed' AND fo.dispatched_at IS NULL AND fo.delivered_at IS NULL AND fo.tracking_number IS NULL) AS ambiguous_closed
    FROM fulfillment.fulfillment_orders fo
   GROUP BY fo.tenant_id, fo.order_ref
), held AS (
  SELECT r.tenant_id, r.reference, r.quantity,
         COALESCE(f.shipped, false)           AS shipped,
         COALESCE(f.marked, false)            AS marked,
         COALESCE(f.ambiguous_closed, false)  AS ambiguous_closed,
         EXISTS (SELECT 1 FROM orders.order_events e
                  WHERE e.tenant_id = r.tenant_id AND e.order_id::text = r.reference AND e.type = 'cancelled') AS cancelled,
         EXISTS (SELECT 1 FROM inventory.inventory_adjustments a
                  WHERE a.tenant_id = r.tenant_id AND a.kind = 'order_shipment' AND a.order_ref = r.reference) AS has_ledger,
         -- durable evidence: the reconcile marker is keyed by the FULFILMENT uuid itself
         EXISTS (SELECT 1 FROM fulfillment.fulfillment_orders x
                   JOIN platform.inbox_processed_events p ON p.message_id = x.id
                  WHERE x.tenant_id = r.tenant_id AND x.order_ref = r.reference AND x.dispatched_at IS NOT NULL
                    AND p.consumer_group = 'inventory.shipment-commit.reconcile') AS reconcile_ack,
         -- live evidence: the marker is keyed by the EVENT uuid, found only through the outbox witness
         EXISTS (SELECT 1 FROM fulfillment.fulfillment_orders x
                   JOIN platform.outbox o ON o.tenant_id = x.tenant_id AND o.key = x.id::text
                                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1'
                   JOIN platform.inbox_processed_events p ON p.message_id = o.id
                  WHERE x.tenant_id = r.tenant_id AND x.order_ref = r.reference AND x.dispatched_at IS NOT NULL
                    AND p.consumer_group = 'inventory.shipment-commit') AS live_ack,
         EXISTS (SELECT 1 FROM fulfillment.fulfillment_orders x
                   JOIN platform.outbox o ON o.tenant_id = x.tenant_id AND o.key = x.id::text
                                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1'
                  WHERE x.tenant_id = r.tenant_id AND x.order_ref = r.reference AND x.dispatched_at IS NOT NULL
                    AND o.status = 'pending') AS witness_pending,
         EXISTS (SELECT 1 FROM fulfillment.fulfillment_orders x
                   JOIN platform.outbox o ON o.tenant_id = x.tenant_id AND o.key = x.id::text
                                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1'
                  WHERE x.tenant_id = r.tenant_id AND x.order_ref = r.reference AND x.dispatched_at IS NOT NULL) AS witness_any
    FROM inventory.reservations r
    LEFT JOIN f ON f.tenant_id = r.tenant_id AND f.order_ref = r.reference
)
SELECT tenant_id,
       CASE WHEN cancelled                                          THEN 'cancelled_order_hold'
            WHEN shipped AND NOT marked                             THEN 'pre_cutover_drift'
            WHEN shipped AND marked AND has_ledger                  THEN 'new_committed_remainder'
            WHEN shipped AND marked AND (reconcile_ack OR live_ack) THEN 'new_acknowledged_anomaly'
            WHEN shipped AND marked AND witness_pending             THEN 'new_pending_proven'
            WHEN shipped AND marked AND witness_any                 THEN 'new_published_without_ack'
            WHEN shipped AND marked                                 THEN 'new_acknowledgement_unknown'
            WHEN ambiguous_closed                                   THEN 'ambiguous_closed'
            ELSE 'ordinary_unshipped_hold' END AS bucket,
       count(*)                  AS reservation_rows,
       sum(quantity)             AS units,
       count(DISTINCT reference) AS distinct_orders
  FROM held
 GROUP BY 1, 2
 ORDER BY 1, 2;

-- 4.2  marked fulfilments without a ledger row, by acknowledgement state and age band, per tenant.
--      A DIAGNOSTIC CANDIDATE list, NOT "should be 0": zero-effect / ambiguous / not_reserved / shortfall outcomes are
--      legitimate. Age bands flag where to LOOK, they assert nothing.
--      acknowledged_reconcile  reconcile marker (durable)         acknowledged_live          live marker via outbox witness
--      pending_proven          outbox row still pending           published_without_ack      outbox row published, no live marker
--      acknowledgement_unknown outbox witness pruned, no reconcile marker
SELECT fo.tenant_id,
       CASE WHEN fo.dispatched_at > now() - interval '15 minutes' THEN '<15m'
            WHEN fo.dispatched_at > now() - interval '1 day'      THEN '<1d'
            ELSE '>=1d' END AS age,
       CASE
         WHEN EXISTS (SELECT 1 FROM platform.inbox_processed_events p
                       WHERE p.message_id = fo.id AND p.consumer_group = 'inventory.shipment-commit.reconcile')
              THEN 'acknowledged_reconcile'
         WHEN EXISTS (SELECT 1 FROM platform.outbox o
                        JOIN platform.inbox_processed_events p ON p.message_id = o.id
                       WHERE o.tenant_id = fo.tenant_id AND o.key = fo.id::text
                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1'
                         AND p.consumer_group = 'inventory.shipment-commit')
              THEN 'acknowledged_live'
         WHEN EXISTS (SELECT 1 FROM platform.outbox o
                       WHERE o.tenant_id = fo.tenant_id AND o.key = fo.id::text
                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1' AND o.status = 'pending')
              THEN 'pending_proven'
         WHEN EXISTS (SELECT 1 FROM platform.outbox o
                       WHERE o.tenant_id = fo.tenant_id AND o.key = fo.id::text
                         AND o.topic = 'fulfillment.order.shipment_dispatched.v1')
              THEN 'published_without_ack'
         ELSE 'acknowledgement_unknown' END AS state,
       count(*) AS candidates
  FROM fulfillment.fulfillment_orders fo
 WHERE fo.dispatched_at IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM inventory.inventory_adjustments a
                    WHERE a.tenant_id = fo.tenant_id AND a.kind = 'order_shipment' AND a.fulfillment_order_id = fo.id)
 GROUP BY 1, 2, 3
 ORDER BY 1, 2, 3;

-- 4.3  fake data, in BOTH tables (do not infer that any email was delivered from stored fake tracking)
SELECT 'fulfillment_orders' AS src, tenant_id, count(*) AS rows_
  FROM fulfillment.fulfillment_orders
 WHERE carrier_reference->>'carrier' = 'offline-carrier'
 GROUP BY tenant_id
UNION ALL
SELECT 'shipments', tenant_id, count(*)
  FROM shipping.shipments
 WHERE carrier = 'offline-carrier'
 GROUP BY tenant_id
 ORDER BY 1, 2;

-- 4.4  pending dispatch / cancellation outbox rows, by tenant and topic. Rows with no tenant are listed explicitly as
--      '(unattributed)' - never dropped.
SELECT 'outbox_pending' AS src, COALESCE(tenant_id, '(unattributed)') AS tenant_id, topic, count(*) AS rows_
  FROM platform.outbox
 WHERE status = 'pending'
   AND topic IN ('fulfillment.order.shipment_dispatched.v1', 'orders.order.cancelled.v1')
 GROUP BY 2, 3
 ORDER BY 2, 3;

-- 4.5  dead-lettered dispatch / cancellation work, by tenant, consumer group and topic (tenant from the preserved
--      headers; a dead letter without it is '(unattributed)').
SELECT 'dead_letters' AS src, COALESCE(headers->>'tenantId', '(unattributed)') AS tenant_id,
       consumer_group, topic, count(*) AS rows_
  FROM platform.dead_letters
 WHERE topic IN ('fulfillment.order.shipment_dispatched.v1', 'orders.order.cancelled.v1')
 GROUP BY 2, 3, 4
 ORDER BY 2, 3, 4;

-- 4.6  the new ledger rows by tenant (AFTER the cutover; before it this is 0)
SELECT tenant_id, count(*) AS order_shipment_rows, count(DISTINCT fulfillment_order_id) AS fulfilments, sum(-delta) AS units_removed
  FROM inventory.inventory_adjustments
 WHERE kind = 'order_shipment'
 GROUP BY tenant_id
 ORDER BY tenant_id;
