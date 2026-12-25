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

/**
 * The ten things the worker's generated client needs, as the probe names them: the eight of migration
 * `20261213000000_inventory_order_shipment`, plus (3b-1b-3 T1b) the `return_request_id` column of
 * `20261214000000_returns_restock` — the newly generated `inventory_adjustments` model selects it on EVERY read, so a
 * worker on a database without it would fail each shipment event - and for the same reason the `refund_request_id`
 * column of `20261217000000_order_refund_restock`. Only the COLUMNS are probed: the CHECKs and partial indexes of those
 * two migrations are never read by the worker.
 */
export const SHIPMENT_COMMIT_SCHEMA_ITEMS: readonly string[] = [
  "column:fulfillment.fulfillment_orders.dispatched_at",
  "column:fulfillment.fulfillment_orders.manual_carrier_name",
  "column:fulfillment.fulfillment_orders.tracking_url",
  "column:inventory.inventory_adjustments.order_ref",
  "column:inventory.inventory_adjustments.fulfillment_order_id",
  "column:inventory.inventory_adjustments.return_request_id",
  "column:inventory.inventory_adjustments.refund_request_id",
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

/**
 * The COMPLETE CHECK expressions the migration creates, exactly as Postgres deparses them
 * (`pg_get_constraintdef`) — fail-closed (Sol T3-A finding 1): a CHECK is accepted only when its whole expression,
 * including the AND/OR grouping, is one of these. Substring presence ("contains 'order_shipment'") is not a
 * predicate: `kind IN (...) AND kind <> 'order_shipment'` contains every kind yet refuses every shipment row, and
 * `... OR (order_ref IS NOT NULL OR fulfillment_order_id IS NOT NULL OR delta < 0)` contains every fragment yet
 * accepts a shipment without an order/fulfilment reference.
 *
 *   CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment'))
 *   CHECK ("kind" <> 'order_shipment' OR ("order_ref" IS NOT NULL AND "fulfillment_order_id" IS NOT NULL
 *                                          AND "delta" < 0))
 *
 * `kind` is TEXT and `delta` INTEGER (migration 20261211000000), so Postgres prints the literals `::text`-cast and
 * `delta < 0` bare. Only whitespace is normalised before comparing (see {@link normalizeCheckDefinition}).
 */
// Deploy this bridge to every worker before widening the CHECK; never roll back to a five-kind-only worker.
// Besides the shipment schema this probe attests only the return_request_id and refund_request_id columns.
export const KIND_CHECK_FIVE_KINDS =
  "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, " +
  "'transfer_in'::text, 'order_shipment'::text])))";
export const KIND_CHECK_SIX_KINDS =
  "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, " +
  "'transfer_in'::text, 'order_shipment'::text, 'order_return'::text])))";
/** Wave 3b-2b-2 adds `order_refund`. Known here first, so the worker of 3b-2b-1 is the bridge for that migration. */
export const KIND_CHECK_SEVEN_KINDS =
  "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, " +
  "'transfer_in'::text, 'order_shipment'::text, 'order_return'::text, 'order_refund'::text])))";
export const SUPPORTED_KIND_CHECK_DEFINITIONS: readonly string[] = [
  KIND_CHECK_FIVE_KINDS,
  KIND_CHECK_SIX_KINDS,
  KIND_CHECK_SEVEN_KINDS,
];

export const SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS: readonly string[] = [
  "CHECK (((kind <> 'order_shipment'::text) OR ((order_ref IS NOT NULL) AND " +
    "(fulfillment_order_id IS NOT NULL) AND (delta < 0))))",
];

/** Harmless representation differences only: runs of whitespace and spacing just inside parentheses. */
export function normalizeCheckDefinition(definition: string): string {
  return definition.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();
}

const SUPPORTED_BY_ITEM: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["check:kind", new Set(SUPPORTED_KIND_CHECK_DEFINITIONS.map(normalizeCheckDefinition))],
  [
    "check:order_shipment",
    new Set(SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS.map(normalizeCheckDefinition)),
  ],
]);

/** True when `item` is not a CHECK item, or when its deparsed definition is exactly a supported expression. */
export function isSupportedCheckDefinition(item: string, definition: unknown): boolean {
  const supported = SUPPORTED_BY_ITEM.get(item);
  if (supported === undefined) {
    return true;
  }
  return typeof definition === "string" && supported.has(normalizeCheckDefinition(definition));
}

interface ProbeRow {
  readonly item: string;
  /** `pg_get_constraintdef` for the two CHECK items, NULL otherwise. */
  readonly definition?: string | null;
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
      SELECT 'column:' || c.table_schema || '.' || c.table_name || '.' || c.column_name AS item,
             NULL::text AS definition
        FROM information_schema.columns c
       WHERE (c.table_schema = 'fulfillment'
              AND c.table_name = 'fulfillment_orders'
              AND c.column_name IN ('dispatched_at', 'manual_carrier_name', 'tracking_url'))
          OR (c.table_schema = 'inventory'
              AND c.table_name = 'inventory_adjustments'
              AND c.column_name IN ('order_ref', 'fulfillment_order_id', 'return_request_id', 'refund_request_id'))
      UNION ALL
      SELECT 'check:kind', pg_get_constraintdef(k.oid)
        FROM pg_constraint k
        JOIN pg_class t ON t.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'inventory'
         AND t.relname = 'inventory_adjustments'
         AND k.conname = 'inventory_adjustments_kind_check'
         AND k.contype = 'c'
         AND k.convalidated
      UNION ALL
      SELECT 'check:order_shipment', pg_get_constraintdef(k.oid)
        FROM pg_constraint k
        JOIN pg_class t ON t.oid = k.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
       WHERE n.nspname = 'inventory'
         AND t.relname = 'inventory_adjustments'
         AND k.conname = 'inventory_adjustments_order_shipment_check'
         AND k.contype = 'c'
         AND k.convalidated
      UNION ALL
      SELECT 'index:unique', NULL::text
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
    // A CHECK counts as present only when its COMPLETE deparsed expression is a supported one (fail-closed).
    const present = new Set(
      rows
        .filter((row) => isSupportedCheckDefinition(row.item, row.definition))
        .map((row) => row.item),
    );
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
