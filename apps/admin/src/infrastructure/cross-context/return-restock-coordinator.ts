import {
  RestockRefusalError,
  type RestockCandidate,
  type RestockReturnedItems,
} from "@platform/inventory";
import type { OrderRepository } from "@platform/orders";
import {
  ReturnRefusalError,
  ReturnStockRefusedError,
  type AcceptPreviewDto,
  type ReturnLineOutcome,
  type ReturnStockPort,
  type ReturnStockRefusal,
  type ReturnStockRequest,
  type ReturnStockResult,
} from "@platform/returns";
import type { LockedOrderState } from "./order-stock-cleanup";
import type { ReturnAcceptPreviewProducer } from "./return-accept-preview";
import type { OrderShipmentSettlement } from "./order-shipment-settlement";
import {
  hasUnrepresentableLocation,
  UNREPRESENTABLE_LOCATION,
  type WarehouseNameReader,
} from "./warehouse-names";

const canon = (ref: string): string => ref.trim().toLowerCase();

export interface ReturnRestockCoordinatorDeps {
  /** FIRST statement of every method. Production: `lockOrderForStock` (it scopes the transaction itself). */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
  /** Inventory's `executeIn`: it never opens a transaction and never retries. */
  readonly restock: Pick<RestockReturnedItems, "executeIn" | "snapshotIn">;
  readonly preview: Pick<ReturnAcceptPreviewProducer, "preview">;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly settlement: Pick<OrderShipmentSettlement, "pendingFor">;
  /** Tenant warehouse names, resolved in ONE bulk read per refusal. */
  readonly warehouseNames: WarehouseNameReader;
}

/**
 * Wave 3b-1b-3 / T3b: Returns' {@link ReturnStockPort} over Inventory's returns restock. It NEVER opens a transaction
 * and never retries: every method runs in the caller's open, tenant-scoped transaction (`tx`), which is the one the
 * Returns use case already uses for the return's own save, so the return, the stock rows, the ledger rows and BOTH
 * outboxes commit or roll back together. It holds no tenant at construction time.
 *
 * `apply` order (the contract): (1) the order lock — idempotent in one transaction, and never gated on the order being
 * open (a delivered or closed order is the normal returnable state); (2) the order's lines; (3) the settlement of
 * every dispatched fulfilment that could feed a restocked line — an unsettled one refuses `SHIPMENT_STOCK_PENDING`
 * BEFORE any allocation, even a partial cap; (4) Inventory's `executeIn` over the restock lines in persisted order.
 *
 * A returned refusal is always PRE-WRITE (the planner decides before the first write). Anything later — a lost claim,
 * a CAS failure, an outbox failure, even an input validation error from Inventory — is THROWN so the caller's
 * transaction rolls back; a lost ledger claim is never read as an already-restocked replay (the Returns use case
 * replays durably from the return's stored decision BEFORE it reaches this port).
 */
export class ReturnRestockCoordinator implements ReturnStockPort {
  constructor(private readonly deps: ReturnRestockCoordinatorDeps) {}

  async preview(request: ReturnStockRequest, tx: unknown): Promise<AcceptPreviewDto> {
    const locked = await this.deps.lockOrder(tx, request.tenantId, request.orderRef);
    if (!locked.exists) throw new Error("order not found for the accept preview");
    return this.deps.preview.preview(request, tx);
  }

  async apply(request: ReturnStockRequest, tx: unknown): Promise<ReturnStockResult> {
    const { deps } = this;
    const locked = await deps.lockOrder(tx, request.tenantId, request.orderRef);
    if (!locked.exists) return { ok: false, refusal: { code: "RESTOCK_UNAVAILABLE" } };

    const restockLines = request.lines.filter((line) => line.disposition === "restock");
    if (restockLines.length === 0) return { ok: true, lines: request.lines.map(noStockEffect) };

    const order = await deps.orders.findById(request.orderRef, request.tenantId, tx);
    if (order === null) return { ok: false, refusal: { code: "RESTOCK_UNAVAILABLE" } };

    const settled = await deps.settlement.pendingFor(
      {
        tenantId: request.tenantId,
        orderRefAliases: request.orderRefAliases,
        orderLines: order.items.map((item) => ({
          orderItemRef: canon(item.id.toString()),
          productRef: item.snapshot.productId,
          variantRef: item.snapshot.variantRef ?? null,
        })),
        lines: restockLines.map((line) => ({
          orderItemRef: line.orderItemRef,
          productRef: line.productRef,
          variantRef: line.variantRef,
        })),
      },
      tx,
    );
    if (settled.pending.length > 0) {
      return {
        ok: false,
        refusal: {
          code: "SHIPMENT_STOCK_PENDING",
          fulfilmentIds: settled.pending.map((pending) => pending.id),
        },
      };
    }

    const planInput = {
      tenantId: request.tenantId,
      orderRef: request.orderRef,
      orderRefAliases: request.orderRefAliases,
      returnRequestId: request.returnId,
      actorId: request.actorId,
      orderLineIdentities: request.orderLineIdentities,
    };

    // PRE-WRITE location guard: Inventory may hold a stock row at ANY nonblank location string, but Returns (and the
    // warehouse registry) speak UUIDs only. Classify an implicated unrepresentable location as a typed review BEFORE
    // the first claim, save or registry query, from the planner's own read-only snapshot — never answer it (the
    // port answer would fail the T3a validator after the write) and never drop the row and reroute the rest.
    const snapshot = await deps.restock.snapshotIn(
      {
        ...planInput,
        lines: restockLines.map((line) => ({
          lineRef: line.orderItemRef,
          productId: line.productRef,
          variantId: line.variantRef,
          quantity: line.quantity,
          itemId: null,
        })),
      },
      tx,
    );
    if (!snapshot.ok) throw snapshot.error;
    if (snapshot.value.lines.length !== restockLines.length) {
      throw new Error("the pool snapshot does not cover the restock lines");
    }
    const unrepresentable = restockLines.flatMap((line, i) => {
      const pool = snapshot.value.lines[i];
      if (pool === undefined || canon(pool.lineRef) !== canon(line.orderItemRef)) {
        throw new Error("the pool snapshot does not cover the restock lines");
      }
      return pool.candidates.some(hasUnrepresentableLocation)
        ? [
            {
              code: "UNREPRESENTABLE_LOCATION",
              reason: UNREPRESENTABLE_LOCATION,
              orderItemRef: line.orderItemRef,
            },
          ]
        : [];
    });
    if (unrepresentable.length > 0) {
      throw new ReturnStockRefusedError(
        new ReturnRefusalError(
          "RETURN_REVIEW_REQUIRED",
          "a stock location of this order cannot be represented and needs review",
          { details: { orderRef: request.orderRef, reasons: unrepresentable } },
        ),
      );
    }

    const restocked = await deps.restock.executeIn(
      {
        ...planInput,
        lines: restockLines.map((line) => ({
          lineRef: line.orderItemRef,
          productId: line.productRef,
          variantId: line.variantRef,
          quantity: line.quantity,
          itemId: line.itemId,
        })),
      },
      tx,
    );
    if (!restocked.ok) {
      if (restocked.error instanceof RestockRefusalError) {
        return { ok: false, refusal: await this.refusalOf(restocked.error, request, tx) };
      }
      throw restocked.error;
    }

    const byLine = new Map(restocked.value.outcomes.map((o) => [canon(o.lineRef), o]));
    return {
      ok: true,
      lines: request.lines.map((line): ReturnLineOutcome => {
        if (line.disposition !== "restock") return noStockEffect(line);
        const done = byLine.get(canon(line.orderItemRef));
        if (done === undefined)
          throw new Error(`restock answered no outcome for ${line.orderItemRef}`);
        return {
          orderItemRef: line.orderItemRef,
          disposition: line.disposition,
          requestedQuantity: done.requested,
          appliedQuantity: done.applied,
          outcome: done.outcome,
          itemId: done.itemId,
          warehouseId: done.warehouseId,
        };
      }),
    };
  }

  /** Maps Inventory's pre-write refusal onto the port's, resolving tenant warehouse names once per warehouse. */
  private async refusalOf(
    refusal: RestockRefusalError,
    request: ReturnStockRequest,
    tx: unknown,
  ): Promise<ReturnStockRefusal> {
    if (refusal.refusalCode === "RESTOCK_REVIEW_REQUIRED") {
      const lines = refusal.lines.flatMap((line) =>
        line.reason === undefined ? [] : [{ orderItemRef: line.lineRef, reason: line.reason }],
      );
      return { code: "RESTOCK_REVIEW_REQUIRED", lines };
    }
    // ONE bulk lookup of the distinct warehouses of every refused candidate (none when there is none).
    const distinct = [
      ...new Set(
        refusal.lines.flatMap((line) =>
          (line.candidates ?? []).map((candidate) => candidate.warehouseId),
        ),
      ),
    ];
    const names: ReadonlyMap<string, string | null> =
      distinct.length === 0
        ? new Map()
        : await this.deps.warehouseNames.namesOf(request.tenantId, distinct, tx);
    const nameOf = (warehouseId: string): string | null => {
      const name = names.get(warehouseId);
      return typeof name === "string" && name.trim() !== "" ? name : null;
    };
    const lines: {
      orderItemRef: string;
      candidates: {
        itemId: string;
        warehouseId: string;
        warehouseName: string | null;
        remaining: number;
      }[];
    }[] = [];
    for (const line of refusal.lines) {
      const candidates: RestockCandidate[] = [...(line.candidates ?? [])];
      lines.push({
        orderItemRef: line.lineRef,
        candidates: candidates.map((candidate) => ({
          itemId: candidate.itemId,
          warehouseId: candidate.warehouseId,
          warehouseName: nameOf(candidate.warehouseId),
          remaining: candidate.remaining,
        })),
      });
    }
    return { code: "RESTOCK_LOCATION_REQUIRED", lines };
  }
}

function noStockEffect(line: ReturnStockRequest["lines"][number]): ReturnLineOutcome {
  return {
    orderItemRef: line.orderItemRef,
    disposition: line.disposition,
    requestedQuantity: line.quantity,
    appliedQuantity: 0,
    outcome: "no_stock_effect",
    itemId: null,
    warehouseId: null,
  };
}
