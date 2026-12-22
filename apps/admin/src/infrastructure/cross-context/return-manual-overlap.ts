import type { TransactionClient } from "@platform/db";

/**
 * Wave 3b-1b-3 / T3b (R2.3, D7): the advisory shown BEFORE an irreversible restock acceptance — how many units staff
 * already put back by hand (`return_restock` receive/adjust) for the same variant since the order's first shipment.
 *
 * It is a warning, never arithmetic: nothing here is subtracted from a cap, and unlinked or racing manual corrections
 * cannot be told apart from this order's return. The scope is the VARIANT (not the order): another order's manual
 * addition for the SKU counts, which is why the name says so.
 */
export const MANUAL_OVERLAP_SCOPE = "variant_since_first_shipment" as const;

/** The read produced no trustworthy number (bad arguments or an unsafe/absent result) — NOT a database failure. */
export class ManualOverlapUnavailableError extends Error {}

export type ManualReturnRestockAdvisory =
  | {
      readonly state: "known";
      readonly quantity: number;
      readonly scope: typeof MANUAL_OVERLAP_SCOPE;
    }
  | { readonly state: "unavailable" };

/**
 * Sum of the POSITIVE `delta` of this tenant's `receive`/`adjust` rows with reason `return_restock` for exactly this
 * product and variant created at or after `since` (the earliest `order_shipment` of the order across its aliases).
 * `order_return` rows (the system's own restocks) and every order are deliberately not filtered: the unlinked manual
 * rows are the point. Raw SQL outside the tenant-where scanner, so the tenant predicate is explicit.
 *
 * A database failure PROPAGATES: inside a Postgres transaction it has aborted the transaction, so the caller must
 * abandon the read, never continue it. Only an absent/unsafe RESULT (or unusable arguments) is
 * {@link ManualOverlapUnavailableError}, never read as zero.
 */
export async function readManualOverlap(
  tenantId: string,
  productRef: string,
  variantRef: string,
  since: Date,
  tx: unknown,
): Promise<number> {
  if (
    tenantId.length === 0 ||
    productRef.length === 0 ||
    variantRef.length === 0 ||
    Number.isNaN(since.getTime())
  ) {
    throw new ManualOverlapUnavailableError(
      "manual overlap needs a tenant, product, variant and anchor",
    );
  }
  const rows: unknown = await (tx as TransactionClient).$queryRaw<{ total: unknown }[]>`
    SELECT COALESCE(SUM("delta"), 0)::bigint AS "total"
      FROM "inventory"."inventory_adjustments"
     WHERE "tenant_id" = ${tenantId} AND "product_ref" = ${productRef} AND "variant_ref" = ${variantRef}
       AND "kind" IN ('receive', 'adjust') AND "reason" = 'return_restock' AND "delta" > 0
       AND "created_at" >= ${since.toISOString()}::timestamp`;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new ManualOverlapUnavailableError("manual overlap read returned no single row");
  }
  const total: unknown = (rows[0] as { total?: unknown } | undefined)?.total;
  if (total === null) return 0;
  const value = typeof total === "bigint" ? safeFromBigInt(total) : total;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ManualOverlapUnavailableError("manual overlap read returned an unsafe total");
  }
  return value;
}

function safeFromBigInt(value: bigint): number | undefined {
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

/**
 * The preview union for one line: `{ known, quantity, scope }` (a known zero is a zero) or `{ unavailable }` when the
 * line has no proven variant, the order has no recorded shipment to anchor on, or the read produced no safe number.
 * Any other failure is rethrown (see {@link readManualOverlap}).
 */
export async function manualReturnRestockAdvisory(
  read: typeof readManualOverlap,
  input: {
    readonly tenantId: string;
    readonly productRef: string;
    readonly variantRef: string | null;
    readonly since: Date | null;
  },
  tx: unknown,
): Promise<ManualReturnRestockAdvisory> {
  if (input.variantRef === null || input.since === null) return { state: "unavailable" };
  try {
    const quantity = await read(
      input.tenantId,
      input.productRef,
      input.variantRef,
      input.since,
      tx,
    );
    return { state: "known", quantity, scope: MANUAL_OVERLAP_SCOPE };
  } catch (error) {
    if (error instanceof ManualOverlapUnavailableError) return { state: "unavailable" };
    throw error;
  }
}
