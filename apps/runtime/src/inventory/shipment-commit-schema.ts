import type { HealthCheck } from "@platform/health";
import type { RuntimeCore } from "../composition";

/**
 * Wave 3b-1b-1 (S2, Sol 3 #3): is the database schema the shipment-commit consumers need actually in place?
 *
 * The migration is applied by the owner BEFORE the release, but a worker can still boot against a database that
 * does not have it (rolled back, restored, wrong environment, half-applied by hand). Reading a generated-model
 * column that is not there would fail on every event, and — worse under `EVENT_TRANSPORT=postgres` — a delivery
 * loop that runs without the consumers would mark `fulfillment.order.shipment_dispatched.v1` and
 * `orders.order.cancelled.v1` rows delivered or unrouted, so the stock effect would be lost for good. The probe
 * therefore decides, BEFORE anything is registered or delivered, whether the worker may handle those events.
 *
 * It checks PREDICATES, not object names: a same-named object on another table, a unique index on the wrong key,
 * a different partial predicate or a weakened CHECK is not "ready". And it is catalog-only: one statement over
 * `information_schema.columns` / `pg_constraint` / `pg_index`, so no generated-model query touches a column that
 * may be absent.
 */

/** The eight things the migration `20261213000000_inventory_order_shipment` creates, as the probe names them. */
export const SHIPMENT_COMMIT_SCHEMA_ITEMS: readonly string[] = [
  "column:fulfillment.fulfillment_orders.dispatched_at",
  "column:fulfillment.fulfillment_orders.manual_carrier_name",
  "column:fulfillment.fulfillment_orders.tracking_url",
  "column:inventory.inventory_adjustments.order_ref",
  "column:inventory.inventory_adjustments.fulfillment_order_id",
  "check:kind",
  "check:order_shipment",
  "index:unique",
];

export interface ShipmentCommitSchemaStatus {
  readonly ready: boolean;
  /** Absent items, named as {@link SHIPMENT_COMMIT_SCHEMA_ITEMS}. Empty when the probe itself failed. */
  readonly missing: readonly string[];
  /** Set only when the probe could not run (connection, permission, ...). */
  readonly error?: string;
}

interface ProbeRow {
  readonly item: string;
}

/**
 * Never throws: a probe that cannot run is reported as "not ready" with the reason, because the caller's answer to
 * "schema missing" and to "cannot tell" is the same — keep the process alive, report unhealthy, deliver nothing.
 */
export async function probeShipmentCommitSchema(
  core: RuntimeCore,
): Promise<ShipmentCommitSchemaStatus> {
  try {
    const rows = await core.prisma.$queryRaw<ProbeRow[]>`
      SELECT 'column:' || c.table_schema || '.' || c.table_name || '.' || c.column_name AS item
        FROM information_schema.columns c
       WHERE (c.table_schema = 'fulfillment'
              AND c.table_name = 'fulfillment_orders'
              AND c.column_name IN ('dispatched_at', 'manual_carrier_name', 'tracking_url'))
          OR (c.table_schema = 'inventory'
              AND c.table_name = 'inventory_adjustments'
              AND c.column_name IN ('order_ref', 'fulfillment_order_id'))
      UNION ALL
      SELECT 'check:kind'
        FROM pg_constraint k
        JOIN pg_class t ON t.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'inventory'
         AND t.relname = 'inventory_adjustments'
         AND k.conname = 'inventory_adjustments_kind_check'
         AND k.contype = 'c'
         AND k.convalidated
         AND strpos(pg_get_constraintdef(k.oid), '''receive''') > 0
         AND strpos(pg_get_constraintdef(k.oid), '''adjust''') > 0
         AND strpos(pg_get_constraintdef(k.oid), '''transfer_out''') > 0
         AND strpos(pg_get_constraintdef(k.oid), '''transfer_in''') > 0
         AND strpos(pg_get_constraintdef(k.oid), '''order_shipment''') > 0
      UNION ALL
      SELECT 'check:order_shipment'
        FROM pg_constraint k
        JOIN pg_class t ON t.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'inventory'
         AND t.relname = 'inventory_adjustments'
         AND k.conname = 'inventory_adjustments_order_shipment_check'
         AND k.contype = 'c'
         AND k.convalidated
         AND strpos(pg_get_constraintdef(k.oid), 'order_shipment') > 0
         AND strpos(pg_get_constraintdef(k.oid), 'order_ref IS NOT NULL') > 0
         AND strpos(pg_get_constraintdef(k.oid), 'fulfillment_order_id IS NOT NULL') > 0
         AND strpos(pg_get_constraintdef(k.oid), 'delta < 0') > 0
      UNION ALL
      SELECT 'index:unique'
        FROM pg_index x
        JOIN pg_class i ON i.oid = x.indexrelid
        JOIN pg_class t ON t.oid = x.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'inventory'
         AND t.relname = 'inventory_adjustments'
         AND i.relname = 'inventory_adjustments_order_shipment_once_idx'
         AND x.indisunique
         AND x.indisvalid
         AND x.indisready
         AND x.indnatts = 3
         AND x.indnkeyatts = 3
         AND regexp_replace(pg_get_expr(x.indpred, x.indrelid), '[() ]|::text', '', 'g')
             = 'kind=''order_shipment'''
         AND (SELECT array_agg(a.attname::text ORDER BY a.attname::text)
                FROM pg_attribute a
               WHERE a.attrelid = x.indrelid AND a.attnum = ANY (x.indkey::int2[]))
             = ARRAY['fulfillment_order_id', 'item_id', 'tenant_id']
    `;
    const present = new Set(rows.map((row) => row.item));
    const missing = SHIPMENT_COMMIT_SCHEMA_ITEMS.filter((item) => !present.has(item));
    return { ready: missing.length === 0, missing };
  } catch (error) {
    return {
      ready: false,
      missing: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * The readiness check registered when the schema is not ready: `/readyz` answers 503 for as long as this process
 * lives (there is no automatic re-probe — "migration applied, then a verified worker restart", S2).
 */
export function shipmentCommitSchemaHealthCheck(status: ShipmentCommitSchemaStatus): HealthCheck {
  return {
    name: "inventory-shipment-commit-schema",
    probe: () =>
      Promise.reject(
        new Error(
          status.error !== undefined
            ? `shipment-commit schema probe failed: ${status.error}`
            : `shipment-commit schema is not ready; missing: ${status.missing.join(", ")}`,
        ),
      ),
  };
}
