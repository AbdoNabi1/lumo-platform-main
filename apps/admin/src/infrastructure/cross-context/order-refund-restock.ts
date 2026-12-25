import {
  RestockRefusalError,
  type RestockCandidate,
  type RestockPoolSnapshotLine,
  type RestockReturnedItems,
  type RestockSnapshotInput,
} from "@platform/inventory";
import type { FulfillmentOrderRepository } from "@platform/fulfillment";
import type { Order } from "@platform/orders";
import {
  OrderShipmentSettlement,
  PrismaOrderShipmentSettlementReader,
} from "./order-shipment-settlement";
import { PrismaOrderRefAliasReader, type OrderRefAliasReader } from "./returns-order-facts.adapter";
import { PrismaWarehouseNameReader, type WarehouseNameReader } from "./warehouse-names";

/**
 * Whether the units a customer has can go back in stock. `ready`: to one place. `choose`: they left several.
 * `pending`: a parcel has left whose stock is not counted yet. `untracked`: no stock was taken for them.
 * `review`: the records do not say, so staff adjust the stock by hand.
 */
export type RefundRestockState = "ready" | "choose" | "pending" | "untracked" | "review";

export interface RefundRestockOptions {
  readonly state: RefundRestockState;
  readonly candidates: readonly (RestockCandidate & {
    /** `null`: the shop has no name for it. */
    readonly warehouseName: string | null;
  })[];
}

export interface RefundRestockLine {
  readonly orderItemId: string;
  readonly quantity: number;
  /** The stock row staff chose. */
  readonly itemId: string;
}

interface RefundRef {
  readonly id: string;
  readonly actorId: string;
}

export interface OrderRefundRestockDeps {
  readonly restock: Pick<RestockReturnedItems, "executeIn" | "previewIn" | "snapshotIn">;
  readonly shipments: Pick<OrderShipmentSettlement, "pendingFor">;
  readonly aliases: OrderRefAliasReader;
  readonly warehouseNames: WarehouseNameReader;
}

const canon = (ref: string): string => ref.toLowerCase();

/**
 * Wave 3b-2b-2: puts refunded units back on the shelf the order took them from, with the planner returns use. Every
 * method runs in the caller's tenant transaction, under the order lock the caller already holds.
 */
export class OrderRefundRestock {
  constructor(private readonly deps: OrderRefundRestockDeps) {}

  /** Where each of these lines could go back to now. Reads only. */
  async optionsFor(
    tenantId: string,
    order: Order,
    orderItemIds: readonly string[],
    tx: unknown,
  ): Promise<ReadonlyMap<string, RefundRestockOptions>> {
    if (orderItemIds.length === 0) return new Map();
    const asked = new Set(orderItemIds.map(canon));
    const items = order.items.filter((item) => asked.has(canon(item.id.toString())));
    const facts = await this.factsOf(tenantId, order, tx);
    const pending = await this.deps.shipments.pendingFor(
      {
        tenantId,
        orderRefAliases: facts.orderRefAliases,
        orderLines: order.items.map(settlementLine),
        lines: items.map(settlementLine),
      },
      tx,
    );
    const snapshot = await this.deps.restock.snapshotIn(
      {
        ...facts,
        lines: items.map((item) => ({ ...stockLine(item), quantity: 1, itemId: null })),
      },
      tx,
    );
    if (!snapshot.ok) throw snapshot.error;
    const pools = new Map(snapshot.value.lines.map((line) => [canon(line.lineRef), line]));
    const warehouseIds = snapshot.value.lines.flatMap((line) =>
      line.candidates.map((candidate) => candidate.warehouseId),
    );
    const names =
      warehouseIds.length === 0
        ? new Map<string, string | null>()
        : await this.deps.warehouseNames.namesOf(tenantId, [...new Set(warehouseIds)], tx);
    return new Map(
      items.map((item) => {
        const id = item.id.toString();
        const waits = (pending.byLine.get(canon(id)) ?? []).length > 0;
        return [
          id,
          waits ? { state: "pending", candidates: [] } : optionsOf(pools.get(canon(id)), names),
        ] as const;
      }),
    );
  }

  /**
   * Checks a choice before any money moves. `null`: at least one line cannot go where staff chose. A line of which
   * only some units can go back is accepted: the page shows how many each place can take.
   */
  async place(
    tenantId: string,
    order: Order,
    refund: RefundRef,
    lines: readonly RefundRestockLine[],
    tx: unknown,
  ): Promise<ReadonlyMap<
    string,
    { readonly itemId: string; readonly warehouseId: string }
  > | null> {
    const options = await this.optionsFor(
      tenantId,
      order,
      lines.map((line) => line.orderItemId),
      tx,
    );
    if ([...options.values()].some(({ state }) => state !== "ready" && state !== "choose")) {
      return null;
    }
    const facts = await this.factsOf(tenantId, order, tx);
    const plan = await this.deps.restock.previewIn(restockInput(facts, order, refund, lines), tx);
    if (!plan.ok) {
      if (plan.error instanceof RestockRefusalError) return null;
      throw plan.error;
    }
    const placed = new Map<string, { readonly itemId: string; readonly warehouseId: string }>();
    plan.value.outcomes.forEach(({ applied, itemId, warehouseId }, index) => {
      const line = lines[index];
      if (line === undefined || applied === 0 || itemId === null || warehouseId === null) return;
      placed.set(line.orderItemId, { itemId, warehouseId });
    });
    return placed.size === lines.length ? placed : null;
  }

  /**
   * How many units of each line went back. The money is already paid, so a line the stock can no longer take is left
   * out (0) and the others still go back; Inventory refuses before its first write. Any other failure throws and the
   * caller's transaction is repeated.
   */
  async putBack(
    tenantId: string,
    order: Order,
    refund: RefundRef,
    asked: readonly RefundRestockLine[],
    tx: unknown,
  ): Promise<ReadonlyMap<string, number>> {
    const back = new Map(asked.map((line) => [line.orderItemId, 0]));
    const facts = await this.factsOf(tenantId, order, tx);
    let lines = asked;
    while (lines.length > 0) {
      const done = await this.deps.restock.executeIn(restockInput(facts, order, refund, lines), tx);
      if (done.ok) {
        done.value.outcomes.forEach(({ applied }, index) => {
          const line = lines[index];
          if (line !== undefined) back.set(line.orderItemId, applied);
        });
        return back;
      }
      if (!(done.error instanceof RestockRefusalError)) throw done.error;
      const refused = new Set(done.error.lines.map((line) => canon(line.lineRef)));
      const left = lines.filter((line) => !refused.has(canon(line.orderItemId)));
      if (left.length === lines.length) throw done.error;
      lines = left;
    }
    return back;
  }

  private async factsOf(
    tenantId: string,
    order: Order,
    tx: unknown,
  ): Promise<Omit<RestockSnapshotInput, "lines">> {
    const orderRef = canon(order.id.toString());
    return {
      tenantId,
      orderRef,
      orderRefAliases: await this.deps.aliases.aliasesOf(tenantId, orderRef, tx),
      orderLineIdentities: order.items.map(({ snapshot }) => ({
        productId: snapshot.productId,
        variantId: snapshot.variantRef ?? null,
      })),
    };
  }
}

/** The production graph, for the API and the worker. */
export function prismaOrderRefundRestock(
  restock: OrderRefundRestockDeps["restock"],
  fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">,
): OrderRefundRestock {
  return new OrderRefundRestock({
    restock,
    aliases: new PrismaOrderRefAliasReader(),
    warehouseNames: new PrismaWarehouseNameReader(),
    shipments: new OrderShipmentSettlement({
      fulfilments,
      settlement: new PrismaOrderShipmentSettlementReader(),
    }),
  });
}

type OrderItem = Order["items"][number];

const settlementLine = (item: OrderItem) => ({
  orderItemRef: canon(item.id.toString()),
  productRef: item.snapshot.productId,
  variantRef: item.snapshot.variantRef ?? null,
});

const stockLine = (item: OrderItem) => ({
  lineRef: canon(item.id.toString()),
  productId: item.snapshot.productId,
  variantId: item.snapshot.variantRef ?? null,
});

function optionsOf(
  pool: RestockPoolSnapshotLine | undefined,
  names: ReadonlyMap<string, string | null>,
): RefundRestockOptions {
  if (pool === undefined) throw new Error("the stock snapshot does not cover the line");
  if (pool.poolState === "absent") return { state: "untracked", candidates: [] };
  if (pool.poolState !== "eligible") return { state: "review", candidates: [] };
  const candidates = pool.candidates.map((candidate) => ({
    ...candidate,
    warehouseName: names.get(candidate.warehouseId) ?? null,
  }));
  return { state: candidates.length === 1 ? "ready" : "choose", candidates };
}

function restockInput(
  facts: Omit<RestockSnapshotInput, "lines">,
  order: Order,
  refund: RefundRef,
  lines: readonly RefundRestockLine[],
) {
  const items = new Map(order.items.map((item) => [canon(item.id.toString()), item]));
  return {
    ...facts,
    refundRequestId: refund.id,
    actorId: refund.actorId,
    lines: lines.map(({ orderItemId, quantity, itemId }) => {
      const item = items.get(canon(orderItemId));
      if (item === undefined) throw new Error("the refund line is not on the order");
      return { ...stockLine(item), quantity, itemId: canon(itemId) };
    }),
  };
}
