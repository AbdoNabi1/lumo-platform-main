import type { TransactionClient } from "@platform/db";
import type { HistoryCursor, InventoryAdjustmentLog } from "@platform/inventory";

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
  assertReadable(tenantId, productRef, variantRef, since);
  const rows: unknown = await (tx as TransactionClient).$queryRaw<{ total: unknown }[]>`
    SELECT COALESCE(SUM("delta"), 0)::bigint AS "total"
      FROM "inventory"."inventory_adjustments"
     WHERE "tenant_id" = ${tenantId} AND "product_ref" = ${productRef} AND "variant_ref" = ${variantRef}
       AND "kind" IN ('receive', 'adjust') AND "reason" = 'return_restock' AND "delta" > 0
       AND "created_at" >= ${since.toISOString()}::timestamp`;
  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new ManualOverlapUnavailableError("manual overlap read returned no single row");
  }
  // The statement COALESCEs, so a SQL NULL cannot be a legitimate answer: a null/absent total is malformed evidence and
  // is UNAVAILABLE like any other unsafe value, never a known zero.
  const total: unknown = (rows[0] as { total?: unknown } | undefined)?.total;
  const value = typeof total === "bigint" ? safeFromBigInt(total) : total;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ManualOverlapUnavailableError("manual overlap read returned an unsafe total");
  }
  return value;
}

function assertReadable(
  tenantId: string,
  productRef: string,
  variantRef: string,
  since: Date,
): void {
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
}

function safeFromBigInt(value: bigint): number | undefined {
  return value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}

const MEMORY_PAGE = 100;

/**
 * The in-memory graph's twin of {@link readManualOverlap}: the same sum over the SAME adjustment log the graph's stock
 * changes write to (the Prisma default would query Inventory's rollback journal, which has no `$queryRaw`). It reads
 * the log's pages (`order_shipment` / `order_return` rows are never requested), keeps only this tenant's positive
 * `receive`/`adjust` `return_restock` rows of exactly this product and variant at or after the anchor, and applies the
 * same safety rule to the total. An empty log is a KNOWN zero — it was read; a failing read propagates.
 */
export function createInMemoryManualOverlapReader(
  log: Pick<InventoryAdjustmentLog, "list">,
): typeof readManualOverlap {
  return async (tenantId, productRef, variantRef, since, tx) => {
    assertReadable(tenantId, productRef, variantRef, since);
    let total = 0;
    let after: HistoryCursor | undefined;
    for (;;) {
      const page = await log.list(
        {
          productId: productRef,
          variantId: variantRef,
          first: MEMORY_PAGE,
          ...(after === undefined ? {} : { after }),
        },
        tenantId,
        tx,
      );
      const rows = page.slice(0, MEMORY_PAGE);
      for (const row of rows) {
        if (
          row.tenantId === tenantId &&
          row.productRef === productRef &&
          row.variantRef === variantRef &&
          (row.kind === "receive" || row.kind === "adjust") &&
          row.reason === "return_restock" &&
          row.delta > 0 &&
          row.createdAt.getTime() >= since.getTime()
        ) {
          total += row.delta;
        }
      }
      const last = rows[rows.length - 1];
      if (page.length <= MEMORY_PAGE || last === undefined) break;
      after = { createdAt: last.createdAt.toISOString(), id: last.id };
    }
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new ManualOverlapUnavailableError("manual overlap read returned an unsafe total");
    }
    return total;
  };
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
