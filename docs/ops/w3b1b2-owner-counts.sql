-- =====================================================================================================================
-- Morbeh wave 3b-1b-2 -- Q1 -- partial-fulfilment accounting counts (read-only, ONE statement, ONE row).
--
-- Mirrors services/fulfillment/src/domain/fulfillment-quantities.ts (status classes, legacy item resolution, the
-- exactness rule and the aggregate status) -- keep the two in step; services/fulfillment/src/infrastructure/
-- owner-counts-sql.integration.test.ts proves every counter equals the TypeScript module on seeded data.
--
-- Run as the owner (superuser) in the Supabase SQL Editor so RLS hides nothing. It shows only the LAST statement's
-- result, hence ONE statement. SELECT only: nothing is written, nothing is corrected from this.
-- Tenant: compared as TEXT; production is TENANT_MODE=single, TENANT_DEFAULT_ID=tenant-local. Change
-- params.tenant_id for a non-single deployment.
--
-- QUANTITIES (Sol 2 #3): an item quantity is valid only when its JSON type is `number` AND it is a positive integer
-- no larger than 9007199254740991 (JS-safe). It is parsed as NUMERIC (never int, so 2147483648 cannot crash this
-- statement); 3.0 counts as 3; the JSON string "3" is INVALID. Invalid values are counted (bad_quantity_items) and
-- never added to or subtracted from any allocation. Valid over-allocation / over-shipment stays UNCLAMPED.
--
-- EXACTNESS: an order is NOT exact when ANY of these is non-zero for it: ambiguous/orphan/mismatched items,
-- duplicate line entries, over-allocated or over-shipped lines, unknown-status fulfilments, dispatch-marker
-- anomalies, invalid quantities (exactly the nine TypeScript warning codes). partial_status_orders uses the SAME rule
-- as deriveAggregateStatus: an order reads "Partially fulfilled" when some units shipped AND (the data is not exact
-- OR not every ordered unit shipped) -- so a fully over-shipped 6-of-5 order and an ambiguous legacy full shipment
-- both count, an exact fully shipped order does not.
--
-- EXPECT (HYPOTHESIS until the owner pastes the real row; "expected zero" is NOT evidence):
--   unattributable_items      = 0   (ambiguous_items + orphan_items + mismatched_items)
--   duplicate_line_entries    = 0   over_allocated_lines = 0   over_shipped_lines = 0
--   unknown_status_fulfilments = 0  dispatch_marker_anomalies = 0  bad_quantity_items = 0  fulfilments_without_order = 0
--   accounting_ok             = true  => activation may proceed. false => BLOCKED: send the row to Opus with a
--                                      handling report (which orders, what to do); change NOTHING.
-- CONTEXT (record, never gate): fulfilments, consuming_fulfilments, orders_with_fulfilments, refless_items,
--   refless_resolved_items, orders_with_several_fulfilments, orders_with_several_consuming, failed_fulfilments (will
--   newly read "In progress"), closed_after_delivery_fulfilments (will newly read "Fulfilled", not "Delivered"),
--   partial_status_orders (will read "Partially fulfilled" the moment the new API is live, even with the flag off),
--   blocked_orders, orders_not_exact, other_tenant_fulfilments.
-- =====================================================================================================================
WITH params AS (SELECT 'tenant-local'::text AS tenant_id),
fos AS (
  SELECT f.id, f.order_ref, f.status, f.dispatched_at, f.delivered_at, f.tracking_number, f.items,
         CASE
           WHEN f.status IN ('delivered','shipment_dispatched','in_transit','out_for_delivery','delivery_failed','returned')
             THEN 'shipped'
           WHEN f.dispatched_at IS NOT NULL THEN 'shipped'
           WHEN f.status = 'closed' AND (f.delivered_at IS NOT NULL OR f.tracking_number IS NOT NULL) THEN 'shipped'
           WHEN f.status IN ('cancelled','closed') THEN 'released'
           WHEN f.status IN ('created','reservation_requested','confirmed','failed','picking_started','picking_completed',
                             'packing_started','packing_completed','shipment_created','tracking_assigned') THEN 'allocated'
           ELSE 'unknown'
         END AS cls
    FROM fulfillment.fulfillment_orders f
    JOIN params p ON f.tenant_id::text = p.tenant_id
),
entries AS (
  SELECT f.id AS fid, f.order_ref, f.cls,
         e.item ->> 'productRef'                          AS product_ref,
         NULLIF(btrim(e.item ->> 'orderItemRef'), '')     AS item_ref,
         NULLIF(btrim(e.item ->> 'variantRef'), '')       AS variant_ref,
         q.qty
    FROM fos f
   CROSS JOIN LATERAL jsonb_array_elements(
           CASE WHEN jsonb_typeof(f.items) = 'array' THEN f.items ELSE '[]'::jsonb END
         ) AS e(item)
   CROSS JOIN LATERAL (
           SELECT CASE WHEN jsonb_typeof(e.item -> 'quantity') = 'number'
                       THEN (e.item ->> 'quantity')::numeric END AS raw
         ) r
   CROSS JOIN LATERAL (
           SELECT CASE WHEN r.raw = trunc(r.raw) AND r.raw > 0 AND r.raw <= 9007199254740991
                       THEN r.raw END AS qty
         ) q
   WHERE f.cls <> 'released'
),
lines AS (
  SELECT oi.id::text AS item_ref, oi.order_id::text AS order_ref, oi.product_ref, oi.variant_ref, oi.quantity
    FROM orders.order_items oi
    JOIN params p ON oi.tenant_id::text = p.tenant_id
),
resolved AS (
  SELECT r0.*,
         CASE WHEN r0.res = 'ok' THEN COALESCE(r0.cited_ref, r0.only_ref) END AS line_ref
    FROM (
      SELECT en.*,
             l.item_ref AS cited_ref,
             c.only_ref,
             CASE WHEN l.item_ref IS NOT NULL AND (l.product_ref IS DISTINCT FROM en.product_ref
                    OR (en.variant_ref IS NOT NULL AND en.variant_ref IS DISTINCT FROM l.variant_ref))
                  THEN l.product_ref END AS mismatched_line_product,
             CASE
               WHEN en.item_ref IS NOT NULL THEN
                 CASE
                   WHEN l.item_ref IS NULL THEN 'orphan'
                   WHEN l.product_ref IS DISTINCT FROM en.product_ref
                     OR (en.variant_ref IS NOT NULL AND en.variant_ref IS DISTINCT FROM l.variant_ref) THEN 'mismatched'
                   ELSE 'ok'
                 END
               WHEN c.n = 1 THEN 'ok'
               WHEN c.n = 0 THEN 'orphan'
               ELSE 'ambiguous'
             END AS res
        FROM entries en
        LEFT JOIN lines l ON en.item_ref IS NOT NULL AND l.item_ref = en.item_ref AND l.order_ref = en.order_ref
        LEFT JOIN LATERAL (
          SELECT count(*) AS n, min(x.item_ref) AS only_ref
            FROM lines x
           WHERE en.item_ref IS NULL AND x.order_ref = en.order_ref AND x.product_ref = en.product_ref
             AND (en.variant_ref IS NULL OR x.variant_ref = en.variant_ref)
        ) c ON true
    ) r0
),
blocked AS (
  SELECT order_ref, product_ref FROM resolved WHERE res <> 'ok' AND product_ref IS NOT NULL
  UNION
  SELECT order_ref, mismatched_line_product FROM resolved WHERE res = 'mismatched'
),
line_sums AS (
  SELECT r.order_ref, r.line_ref,
         sum(r.qty)                                  AS consumed,
         sum(r.qty) FILTER (WHERE r.cls = 'shipped') AS shipped
    FROM resolved r
   WHERE r.res = 'ok' AND r.line_ref IS NOT NULL
   GROUP BY r.order_ref, r.line_ref
),
line_state AS (
  SELECT l.order_ref, l.item_ref, l.quantity,
         COALESCE(ls.consumed, 0) AS consumed,
         COALESCE(ls.shipped, 0)  AS shipped,
         EXISTS (SELECT 1 FROM blocked b WHERE b.order_ref = l.order_ref AND b.product_ref = l.product_ref) AS is_blocked
    FROM lines l
    LEFT JOIN line_sums ls ON ls.order_ref = l.order_ref AND ls.line_ref = l.item_ref
),
dups AS (
  SELECT fid, line_ref, count(*) AS n FROM resolved WHERE res = 'ok' GROUP BY fid, line_ref HAVING count(*) > 1
),
per_order AS (
  SELECT o.order_ref,
         (SELECT count(*) FROM resolved r WHERE r.order_ref = o.order_ref AND r.res <> 'ok')            AS n_unresolved,
         COALESCE((SELECT sum(d.n - 1) FROM dups d JOIN fos f ON f.id = d.fid WHERE f.order_ref = o.order_ref), 0) AS n_dups,
         (SELECT count(*) FROM line_state s WHERE s.order_ref = o.order_ref AND NOT s.is_blocked
            AND s.consumed > s.quantity)                                                                 AS n_over_alloc,
         (SELECT count(*) FROM line_state s WHERE s.order_ref = o.order_ref AND NOT s.is_blocked
            AND s.shipped > s.quantity)                                                                  AS n_over_ship,
         (SELECT count(*) FROM fos f WHERE f.order_ref = o.order_ref AND f.cls = 'unknown')              AS n_unknown,
         (SELECT count(*) FROM fos f WHERE f.order_ref = o.order_ref AND f.dispatched_at IS NOT NULL
            AND f.status NOT IN ('delivered','shipment_dispatched','in_transit','out_for_delivery','delivery_failed',
                                 'returned','closed'))                                                   AS n_marker,
         (SELECT count(*) FROM entries e WHERE e.order_ref = o.order_ref AND e.qty IS NULL)              AS n_badq,
         COALESCE((SELECT sum(e.qty) FROM entries e WHERE e.order_ref = o.order_ref AND e.cls = 'shipped'), 0)
                                                                                                         AS shipped_signal,
         NOT EXISTS (SELECT 1 FROM line_state s WHERE s.order_ref = o.order_ref AND s.shipped < s.quantity) AS all_shipped
    FROM (SELECT DISTINCT order_ref FROM fos) o
),
per_order_status AS (
  SELECT p.*,
         (p.n_unresolved + p.n_dups + p.n_over_alloc + p.n_over_ship + p.n_unknown + p.n_marker + p.n_badq = 0) AS is_exact
    FROM per_order p
)
SELECT s.*,
       (s.ambiguous_items = 0 AND s.orphan_items = 0 AND s.mismatched_items = 0
        AND s.duplicate_line_entries = 0 AND s.over_allocated_lines = 0 AND s.over_shipped_lines = 0
        AND s.unknown_status_fulfilments = 0 AND s.dispatch_marker_anomalies = 0
        AND s.bad_quantity_items = 0 AND s.fulfilments_without_order = 0) AS accounting_ok
  FROM (
    SELECT
      (SELECT count(*) FROM fos)                                                AS fulfilments,
      (SELECT count(*) FROM fos WHERE cls <> 'released')                        AS consuming_fulfilments,
      (SELECT count(DISTINCT order_ref) FROM fos)                               AS orders_with_fulfilments,
      (SELECT count(*) FROM entries WHERE item_ref IS NULL)                     AS refless_items,
      (SELECT count(*) FROM resolved WHERE item_ref IS NULL AND res = 'ok')     AS refless_resolved_items,
      (SELECT count(*) FROM resolved WHERE res = 'ambiguous')                   AS ambiguous_items,
      (SELECT count(*) FROM resolved WHERE res = 'orphan')                      AS orphan_items,
      (SELECT count(*) FROM resolved WHERE res = 'mismatched')                  AS mismatched_items,
      COALESCE((SELECT sum(n - 1) FROM dups), 0)                                AS duplicate_line_entries,
      (SELECT count(*) FROM line_state WHERE NOT is_blocked AND consumed > quantity) AS over_allocated_lines,
      (SELECT count(*) FROM line_state WHERE NOT is_blocked AND shipped > quantity)  AS over_shipped_lines,
      (SELECT count(DISTINCT order_ref) FROM line_state WHERE NOT is_blocked AND consumed > quantity)
                                                                                AS over_allocated_orders,
      (SELECT count(*) FROM (SELECT order_ref FROM fos GROUP BY order_ref HAVING count(*) > 1) x)
                                                                                AS orders_with_several_fulfilments,
      (SELECT count(*) FROM (SELECT order_ref FROM fos WHERE cls <> 'released' GROUP BY order_ref HAVING count(*) > 1) x)
                                                                                AS orders_with_several_consuming,
      (SELECT count(*) FROM per_order_status WHERE n_unresolved > 0)            AS blocked_orders,
      (SELECT count(*) FROM per_order_status WHERE NOT is_exact)                AS orders_not_exact,
      (SELECT count(*) FROM per_order_status
        WHERE shipped_signal > 0 AND (NOT is_exact OR NOT all_shipped))         AS partial_status_orders,
      (SELECT count(*) FROM fos WHERE cls = 'unknown')                          AS unknown_status_fulfilments,
      (SELECT count(*) FROM fos WHERE dispatched_at IS NOT NULL
          AND status NOT IN ('delivered','shipment_dispatched','in_transit','out_for_delivery','delivery_failed',
                             'returned','closed'))                              AS dispatch_marker_anomalies,
      (SELECT count(*) FROM entries WHERE qty IS NULL)                          AS bad_quantity_items,
      (SELECT count(*) FROM fos WHERE NOT EXISTS (
          SELECT 1 FROM orders.orders o JOIN params p ON o.tenant_id::text = p.tenant_id
           WHERE o.id::text = fos.order_ref))                                   AS fulfilments_without_order,
      (SELECT count(*) FROM fos WHERE status = 'failed')                        AS failed_fulfilments,
      (SELECT count(*) FROM fos WHERE status = 'closed' AND delivered_at IS NOT NULL)
                                                                                AS closed_after_delivery_fulfilments,
      (SELECT count(*) FROM fulfillment.fulfillment_orders f JOIN params p ON f.tenant_id::text <> p.tenant_id)
                                                                                AS other_tenant_fulfilments
  ) s;
