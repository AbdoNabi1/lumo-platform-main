import type { RestockReturnedItems } from "@platform/inventory";
import type { OrderRepository } from "@platform/orders";
import type { AcceptPreviewDto, ReturnStockRequest } from "@platform/returns";
import type { OrderShipmentSettlement } from "./order-shipment-settlement";
import { hasUnrepresentableLocation, type WarehouseNameReader } from "./warehouse-names";
import {
  manualReturnRestockAdvisory,
  readManualOverlap,
  type ManualReturnRestockAdvisory,
} from "./return-manual-overlap";

const canon = (ref: string): string => ref.trim().toLowerCase();
const nameOrNull = (name: string | null | undefined): string | null =>
  typeof name === "string" && name.trim() !== "" ? name : null;

export interface ReturnAcceptPreviewDeps {
  /** The read-only candidate snapshot of the SAME planner `executeIn` uses. */
  readonly restock: Pick<RestockReturnedItems, "snapshotIn">;
  readonly settlement: Pick<OrderShipmentSettlement, "pendingFor">;
  readonly orders: Pick<OrderRepository, "findById">;
  /** Tenant warehouse names, resolved in ONE bulk read per preview. */
  readonly warehouseNames: WarehouseNameReader;
  /** Test seam; production reads the real ledger. */
  readonly readManualOverlap?: typeof readManualOverlap;
}

/**
 * Builds the {@link AcceptPreviewDto} shown before an irreversible restock acceptance (R2.3), entirely from reads in the
 * caller's lock-holding tenant transaction. Truthfulness over convenience:
 *  - candidates are the planner's own pre-allocation snapshot, with their tenant warehouse names from one bulk read
 *    (null on a miss);
 *  - an unsettled dispatch that could feed a line makes that line `pending` (settle first), whatever else is known;
 *  - the manual-overlap advisory is `unavailable` when it cannot be anchored or read safely, never a made-up zero;
 *  - any failed required read REJECTS the whole preview (the list then shows it unavailable) — a preview is never an
 *    empty eligible set, and a transaction a failed statement may have aborted is never continued.
 */
export class ReturnAcceptPreviewProducer {
  constructor(private readonly deps: ReturnAcceptPreviewDeps) {}

  async preview(request: ReturnStockRequest, tx: unknown): Promise<AcceptPreviewDto> {
    const { deps } = this;
    const order = await deps.orders.findById(request.orderRef, request.tenantId, tx);
    if (order === null) throw new Error("order not found for the accept preview");
    const orderLines = order.items.map((item) => ({
      orderItemRef: canon(item.id.toString()),
      productRef: item.snapshot.productId,
      variantRef: item.snapshot.variantRef ?? null,
    }));

    const snapshot = await deps.restock.snapshotIn(
      {
        tenantId: request.tenantId,
        orderRef: request.orderRef,
        orderRefAliases: request.orderRefAliases,
        returnRequestId: request.returnId,
        actorId: request.actorId,
        lines: request.lines.map((line) => ({
          lineRef: line.orderItemRef,
          productId: line.productRef,
          variantId: line.variantRef,
          quantity: line.quantity,
          itemId: null,
        })),
        orderLineIdentities: request.orderLineIdentities,
      },
      tx,
    );
    if (!snapshot.ok) throw snapshot.error;
    const pools = snapshot.value.lines;
    if (
      pools.length !== request.lines.length ||
      request.lines.some((line, i) => canon(pools[i]?.lineRef ?? "") !== canon(line.orderItemRef))
    ) {
      throw new Error("the pool snapshot does not cover the returned lines");
    }

    const pending = await deps.settlement.pendingFor(
      {
        tenantId: request.tenantId,
        orderRefAliases: request.orderRefAliases,
        orderLines,
        lines: request.lines.map((line) => ({
          orderItemRef: line.orderItemRef,
          productRef: line.productRef,
          variantRef: line.variantRef,
        })),
      },
      tx,
    );

    // Warehouse names: ONE bulk lookup of the distinct warehouses of every published candidate (none when none is).
    const isPending = (ref: string): boolean => (pending.byLine.get(canon(ref))?.length ?? 0) > 0;
    // A line whose pool names a location Returns cannot represent (a legacy non-UUID warehouse/item id) is explicitly
    // `review` with no candidates (pending still wins: settle first). Never a fabricated id, never the row dropped and
    // the rest rerouted, never a UUID-typed registry query with that text.
    const unrepresentable = (i: number, ref: string): boolean =>
      !isPending(ref) && (pools[i]?.candidates ?? []).some(hasUnrepresentableLocation);
    const published = new Set<string>();
    for (const [i, line] of request.lines.entries()) {
      if (isPending(line.orderItemRef) || unrepresentable(i, line.orderItemRef)) continue;
      for (const candidate of pools[i]?.candidates ?? []) published.add(candidate.warehouseId);
    }
    const names: ReadonlyMap<string, string | null> =
      published.size === 0
        ? new Map()
        : await deps.warehouseNames.namesOf(request.tenantId, [...published], tx);

    const read = deps.readManualOverlap ?? readManualOverlap;
    const advisories = new Map<string, ManualReturnRestockAdvisory>();
    const advisoryOf = async (
      productRef: string,
      variantRef: string | null,
    ): Promise<ManualReturnRestockAdvisory> => {
      const key = `${productRef}\u0000${variantRef ?? ""}`;
      const cached = advisories.get(key);
      if (cached !== undefined) return cached;
      const advisory = await manualReturnRestockAdvisory(
        read,
        {
          tenantId: request.tenantId,
          productRef,
          variantRef,
          since: snapshot.value.firstShipmentAt,
        },
        tx,
      );
      advisories.set(key, advisory);
      return advisory;
    };

    const out: AcceptPreviewDto["lines"][number][] = [];
    for (const [i, line] of request.lines.entries()) {
      const pool = pools[i];
      if (pool === undefined)
        throw new Error("the pool snapshot does not cover the returned lines");
      const blocked = isPending(line.orderItemRef);
      const unreadable = unrepresentable(i, line.orderItemRef);
      out.push({
        orderItemRef: line.orderItemRef,
        requestedQuantity: line.quantity,
        candidates:
          blocked || unreadable
            ? []
            : pool.candidates.map((candidate) => ({
                itemId: candidate.itemId,
                warehouseId: candidate.warehouseId,
                warehouseName: nameOrNull(names.get(candidate.warehouseId)),
                remaining: candidate.remaining,
              })),
        poolState: blocked ? "pending" : unreadable ? "review" : pool.poolState,
        shipmentPending: blocked,
        manualReturnRestock: await advisoryOf(line.productRef, line.variantRef),
      });
    }
    return { lines: out };
  }
}
