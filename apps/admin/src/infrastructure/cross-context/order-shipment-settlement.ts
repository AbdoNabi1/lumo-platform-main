import type { TransactionClient } from "@platform/db";
import type { FulfillmentOrderRepository } from "@platform/fulfillment";

/**
 * Wave 3b-1b-3 / T3b: which dispatched fulfilments of an order have NOT yet had their stock settled (A2 5.5), so a
 * returns restock never decides on stock a dispatch has not yet deducted.
 *
 * A fulfilment is pending when `dispatchedAt` is set AND it has no `order_shipment` ledger row AND the reconciler left
 * no completion marker for it — exactly the reconciler's own candidate predicate, restricted to one order's fulfilments
 * (no cursor, no limit). The marker key is the reconciler's: `inventory.shipment-commit.reconcile` keyed by the
 * FULFILMENT id (the live group's marker is keyed by an outbox row id and can never be joined to a fulfilment).
 *
 * The constant is defined HERE (apps/admin) because `apps/runtime` depends on this package, not the other way round;
 * the reconciler re-exports it, so the two can never drift.
 */
export const SHIPMENT_COMMIT_RECONCILE_GROUP = "inventory.shipment-commit.reconcile";

export interface FulfilmentSettlement {
  readonly id: string;
  /** At least one `order_shipment` ledger row exists for the fulfilment. */
  readonly ledgered: boolean;
  /** The reconciler recorded a completion marker for the fulfilment (a finished attempt with no ledger effect). */
  readonly reconciled: boolean;
}

export interface OrderShipmentSettlementReader {
  /** `tx` REQUIRED: the lock-holding transaction. Ids not owned by `tenantId` are simply absent from the answer. */
  settlementOf(
    tenantId: string,
    fulfilmentIds: readonly string[],
    tx: unknown,
  ): Promise<readonly FulfilmentSettlement[]>;
}

/** Production reader: one statement in the caller's transaction, the tenant predicate on the fulfilment row itself. */
export class PrismaOrderShipmentSettlementReader implements OrderShipmentSettlementReader {
  async settlementOf(
    tenantId: string,
    fulfilmentIds: readonly string[],
    tx: unknown,
  ): Promise<readonly FulfilmentSettlement[]> {
    if (fulfilmentIds.length === 0) return [];
    const ids = [...fulfilmentIds];
    const rows = await (tx as TransactionClient).$queryRaw<
      { id: string; ledgered: unknown; reconciled: unknown }[]
    >`
      SELECT fo."id"::text AS "id",
             EXISTS (SELECT 1 FROM "inventory"."inventory_adjustments" a
                      WHERE a."tenant_id" = fo."tenant_id" AND a."kind" = 'order_shipment'
                        AND a."fulfillment_order_id" = fo."id") AS "ledgered",
             EXISTS (SELECT 1 FROM "platform"."inbox_processed_events" p
                      WHERE p."consumer_group" = ${SHIPMENT_COMMIT_RECONCILE_GROUP}
                        AND p."message_id" = fo."id") AS "reconciled"
        FROM "fulfillment"."fulfillment_orders" fo
       WHERE fo."tenant_id" = ${tenantId} AND fo."id" = ANY(${ids}::uuid[])`;
    return rows.map((row) => ({
      id: row.id,
      ledgered: row.ledgered === true,
      reconciled: row.reconciled === true,
    }));
  }
}

/** In-memory graph: there is no marker table, so only a recorded shipment row settles a fulfilment. */
export class LedgerOnlySettlementReader implements OrderShipmentSettlementReader {
  constructor(
    private readonly ledger: {
      findOrderShipments(
        fulfillmentOrderId: string,
        tenantId: string,
        tx: unknown,
      ): Promise<readonly unknown[]>;
    },
  ) {}

  async settlementOf(
    tenantId: string,
    fulfilmentIds: readonly string[],
    tx: unknown,
  ): Promise<readonly FulfilmentSettlement[]> {
    const out: FulfilmentSettlement[] = [];
    for (const id of fulfilmentIds) {
      const rows = await this.ledger.findOrderShipments(id, tenantId, tx);
      out.push({ id, ledgered: rows.length > 0, reconciled: false });
    }
    return out;
  }
}

/** One line of the order as Orders recorded it (the authority for a fulfilment item's line snapshot). */
export interface SettlementOrderLine {
  /** Canonical lowercase uuid. */
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
}

/** One line a restock is asked about. */
export interface SettlementReturnLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
}

export interface PendingShipment {
  readonly id: string;
  readonly dispatchedAt: Date;
}

export interface PendingShipments {
  /** Every unsettled dispatched fulfilment that could feed ANY asked line, ordered by dispatch time then id. */
  readonly pending: readonly PendingShipment[];
  /** Per canonical `orderItemRef` of an asked line: the unsettled fulfilments that could feed that line's pool. */
  readonly byLine: ReadonlyMap<string, readonly PendingShipment[]>;
}

/** The fields of a fulfilment item the relevance rule reads (`FulfillmentItem`, structurally). */
interface FulfilmentItemFacts {
  readonly productRef: { readonly value: string };
  readonly orderItemRef?: string | undefined;
  readonly variantRef?: string | undefined;
}

const canon = (ref: string): string => ref.trim().toLowerCase();

/**
 * Whether one item of an unsettled dispatch could have deducted units of the asked line's pool (conservative: R2.2).
 * The product must match. The item's effective variant is its explicit one, else the variant of the order line it
 * names when that line is of the same product, else UNKNOWN. An unknown variant, an asked line with no proven
 * variant, or a matching variant all block; only a PROVEN different variant excludes the item. A different line ref
 * alone never excludes it (a sibling line shares the pool), and conflicting identity — an explicit variant against a
 * different line snapshot, or a named line that is missing or of another product — fails closed.
 */
export function shipmentCouldFeedLine(
  item: FulfilmentItemFacts,
  orderLines: readonly SettlementOrderLine[],
  line: SettlementReturnLine,
): boolean {
  if (item.productRef.value !== line.productRef) return false;
  let snapshotVariant: string | null = null;
  if (item.orderItemRef !== undefined) {
    const named = orderLines.find(
      (candidate) => canon(candidate.orderItemRef) === canon(item.orderItemRef ?? ""),
    );
    if (named === undefined || named.productRef !== item.productRef.value) return true;
    snapshotVariant = named.variantRef;
  }
  const explicit = item.variantRef ?? null;
  if (explicit !== null && snapshotVariant !== null && explicit !== snapshotVariant) return true;
  const effective = explicit ?? snapshotVariant;
  if (effective === null || line.variantRef === null) return true;
  return effective === line.variantRef;
}

export interface OrderShipmentSettlementDeps {
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">;
  readonly settlement: OrderShipmentSettlementReader;
}

/**
 * Reads every fulfilment of the order (any status, any partial-fulfilment flag) over the WHOLE alias set with the
 * caller's tenant and lock-holding transaction, probes only the dispatched ids, and answers which unsettled ones could
 * feed each asked line. Pure reads: it never runs cleanup or any other side effect.
 */
export class OrderShipmentSettlement {
  constructor(private readonly deps: OrderShipmentSettlementDeps) {}

  async pendingFor(
    input: {
      readonly tenantId: string;
      readonly orderRefAliases: readonly string[];
      readonly orderLines: readonly SettlementOrderLine[];
      readonly lines: readonly SettlementReturnLine[];
    },
    tx: unknown,
  ): Promise<PendingShipments> {
    const byRef = await this.deps.fulfilments.findAllByOrderRefs(
      input.orderRefAliases,
      input.tenantId,
      tx,
    );
    const dispatched = [...byRef.values()]
      .flat()
      .filter((fulfilment) => fulfilment.dispatchedAt !== undefined);
    const empty = new Map(
      input.lines.map((line) => [canon(line.orderItemRef), [] as PendingShipment[]]),
    );
    if (dispatched.length === 0) return { pending: [], byLine: empty };

    const settled = new Map(
      (
        await this.deps.settlement.settlementOf(
          input.tenantId,
          dispatched.map((fulfilment) => fulfilment.id.toString()),
          tx,
        )
      ).map((row) => [row.id, row]),
    );
    const unsettled = dispatched
      .filter((fulfilment) => {
        const row = settled.get(fulfilment.id.toString());
        // absent from the answer is NOT settled: a dispatch without proof is pending
        return row === undefined || (!row.ledgered && !row.reconciled);
      })
      .sort(
        (a, b) =>
          (a.dispatchedAt?.getTime() ?? 0) - (b.dispatchedAt?.getTime() ?? 0) ||
          (a.id.toString() < b.id.toString() ? -1 : a.id.toString() > b.id.toString() ? 1 : 0),
      );

    const byLine = new Map<string, PendingShipment[]>();
    const union = new Map<string, PendingShipment>();
    for (const line of input.lines) {
      const blocking: PendingShipment[] = [];
      for (const fulfilment of unsettled) {
        if (
          fulfilment.dispatchedAt === undefined ||
          !fulfilment.items.some((item) => shipmentCouldFeedLine(item, input.orderLines, line))
        )
          continue;
        const pending = { id: fulfilment.id.toString(), dispatchedAt: fulfilment.dispatchedAt };
        blocking.push(pending);
        union.set(pending.id, pending);
      }
      byLine.set(canon(line.orderItemRef), blocking);
    }
    return {
      pending: unsettled.flatMap((fulfilment) => {
        const found = union.get(fulfilment.id.toString());
        return found === undefined ? [] : [found];
      }),
      byLine,
    };
  }
}
