import type { TransactionClient } from "@platform/db";
import type { FulfillmentOrderRepository } from "@platform/fulfillment";
import type { OrderLedgerReader } from "@platform/inventory";
import type { OrderRepository } from "@platform/orders";
import type { ReturnOrderFacts, ReturnOrdersPort } from "@platform/returns";
import type { LockedOrderState } from "./order-stock-cleanup";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Fulfilment statuses that PROVE a parcel left before the dispatch marker (`dispatchedAt`) existed: dispatched,
 * moving, handed to a customer, failed to deliver, or sent back. `closed`/`cancelled` alone prove nothing.
 */
const DISPATCHED_STATUSES: ReadonlySet<string> = new Set([
  "shipment_dispatched",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "returned",
]);

/** Every historical spelling of one order id in the fulfilment table (L-A1). */
export interface OrderRefAliasReader {
  /**
   * `canonical` plus the DISTINCT stored `order_ref` values of this tenant's fulfilments that equal it up to case and
   * surrounding whitespace — never any other spelling. Read inside the caller's tenant transaction.
   */
  aliasesOf(tenantId: string, canonical: string, tx: unknown): Promise<readonly string[]>;
}

/** Production alias reader: one tenant-predicated DISTINCT read over `fulfillment.fulfillment_orders`. */
export class PrismaOrderRefAliasReader implements OrderRefAliasReader {
  async aliasesOf(tenantId: string, canonical: string, tx: unknown): Promise<readonly string[]> {
    const rows = await (tx as TransactionClient).$queryRaw<{ order_ref: string }[]>`
      SELECT DISTINCT "order_ref" FROM "fulfillment"."fulfillment_orders"
      WHERE "tenant_id" = ${tenantId} AND lower(btrim("order_ref")) = ${canonical}`;
    return withCanonicalFirst(
      canonical,
      rows.map((row) => row.order_ref),
    );
  }
}

/** In-memory graph: there is no historical spelling to discover; the canonical id is the only alias. */
export class CanonicalOnlyAliasReader implements OrderRefAliasReader {
  aliasesOf(_tenantId: string, canonical: string): Promise<readonly string[]> {
    return Promise.resolve([canonical]);
  }
}

function withCanonicalFirst(canonical: string, found: readonly string[]): readonly string[] {
  const out = [canonical];
  for (const ref of found) {
    // only a spelling that IS the canonical uuid up to case/whitespace is an alias
    if (!out.includes(ref) && ref.trim().toLowerCase() === canonical) out.push(ref);
  }
  return out;
}

export interface ReturnOrderFactsDeps {
  /** FIRST statement of every locking read. Production: `lockOrderForStock` (sets the tenant scope itself). */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">;
  readonly ledger: OrderLedgerReader;
  readonly aliases: OrderRefAliasReader;
}

/**
 * Returns' {@link ReturnOrdersPort} over the Orders, Fulfilment and Inventory-ledger reads, ALL inside the caller's
 * (tenant-scoped) transaction — never through a controller, which would open a second transaction while the lock is
 * held in the first.
 *
 * Order of effects (`lockAndReadInTx`): (1) normalize the supplied spelling — trim, require a hyphenated UUID,
 * lowercase — and answer `null` WITHOUT locking or querying when it is not one; (2) lock the CANONICAL order row;
 * (3) read the order's lines/history under that lock; (4) discover the fulfilment spellings once (L-A1) and reuse them
 * for the fulfilment read and the ledger read. Another tenant's order answers `null` (every read is tenant-filtered).
 * Any failed read propagates: unavailable facts must stop the create, never read as "nothing shipped".
 */
export class ReturnOrderFactsAdapter implements ReturnOrdersPort {
  private readonly deps: ReturnOrderFactsDeps;

  constructor(deps: ReturnOrderFactsDeps) {
    this.deps = deps;
  }

  async lockAndReadInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<ReturnOrderFacts | null> {
    const canonical = normalize(orderRef);
    if (canonical === null) return null;
    const locked = await this.deps.lockOrder(tx, tenantId, canonical);
    if (!locked.exists) return null;
    return this.read(canonical, tenantId, tx, locked.open);
  }

  async readInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<ReturnOrderFacts | null> {
    const canonical = normalize(orderRef);
    if (canonical === null) return null;
    return this.read(canonical, tenantId, tx, undefined);
  }

  private async read(
    canonical: string,
    tenantId: string,
    tx: unknown,
    lockedOpen: boolean | undefined,
  ): Promise<ReturnOrderFacts | null> {
    const order = await this.deps.orders.findById(canonical, tenantId, tx);
    if (order === null) return null;
    const history = order.history.map((event) => event.type);
    const cancelled = history.includes("cancelled");
    const open = lockedOpen ?? !history.some((type) => type === "cancelled" || type === "closed");

    const orderRefAliases = await this.deps.aliases.aliasesOf(tenantId, canonical, tx);
    const byRef = await this.deps.fulfilments.findAllByOrderRefs(orderRefAliases, tenantId, tx);
    let dispatched = false;
    for (const fulfilments of byRef.values()) {
      for (const fulfilment of fulfilments) {
        if (
          fulfilment.dispatchedAt !== undefined ||
          fulfilment.deliveredAt !== undefined ||
          DISPATCHED_STATUSES.has(fulfilment.status.value)
        ) {
          dispatched = true;
        }
      }
    }
    // a recorded stock deduction is the strongest evidence; only read the ledger when the cheaper proof is absent
    const deducted =
      dispatched ||
      (await this.deps.ledger.findOrderLedger(tenantId, orderRefAliases, tx)).some(
        (entry) => entry.kind === "order_shipment",
      );

    return {
      canonicalRef: canonical,
      open,
      cancelled,
      hasShipmentEvidence: deducted,
      orderRefAliases,
      lines: order.items.map((item) => ({
        orderItemRef: item.id.toString().toLowerCase(),
        productRef: item.snapshot.productId,
        variantRef: item.snapshot.variantRef ?? null,
        // What a return may claim: not units refunded before they shipped, nor shipped ones already paid back.
        // A line with none left stays, so an older return of it still finds its line.
        quantity: item.returnableQuantity,
      })),
    };
  }
}

function normalize(orderRef: string): string | null {
  const trimmed = orderRef.trim();
  return UUID.test(trimmed) ? trimmed.toLowerCase() : null;
}
