import type { Principal } from "@platform/contracts";
import { isOpenOrder, type Order } from "@platform/orders";
import type { Paginated } from "@platform/types";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import {
  fulfillmentFactsOf,
  inUnfulfilledView,
  linesOfOrder,
  type OrderFulfilmentFacts,
} from "./fulfillment-statuses-of";

/** How many orders are examined per request at most, however few of them match. */
export const UNFULFILLED_SCAN_CAP = 500;
const BATCH = 100;
const DEFAULT_PAGE = 20;

export type UnfulfilledOrdersResult =
  | {
      readonly ok: true;
      readonly page: Paginated<Order>;
      /**
       * The REAL fulfilment facts of each returned order (a partially fulfilled order keeps its
       * `partially_fulfilled` badge and its warnings); never a hard-coded "unfulfilled".
       */
      readonly facts: ReadonlyMap<string, OrderFulfilmentFacts>;
    }
  | { readonly ok: false; readonly response: AdminResponse };

/**
 * `GET /orders?fulfillment=unfulfilled`: the orders the dashboard "Orders to fulfill" card counts.
 * The fulfilment state of an order lives in the Fulfillment context, so it cannot be a WHERE on the
 * orders table; like the existing status filter, this walks the list newest first in batches, keeps
 * the orders that are open ({@link isOpenOrder}: never cancelled, not closed) AND still have units to
 * allocate (`remainingToAllocate > 0`, or blocked legacy data that needs review — {@link inUnfulfilledView};
 * NOT an enum comparison, NOT "shipped < ordered"), from ONE batched all-fulfilments read per batch (the
 * very function the list uses), and stops at a full page or after {@link UNFULFILLED_SCAN_CAP} orders.
 *
 * The cursor is always an order id this call returned or examined, so the next page resumes exactly
 * where this one stopped: a page may come back short while `hasNextPage` is still true when the cap
 * was hit first. A failed read is answered as the failure, never as an empty or partial list.
 */
export async function listUnfulfilledOrders(
  admin: Pick<WiredAdmin, "orders">,
  principal: Principal,
  tenantId: string,
  query: Omit<Parameters<WiredAdmin["orders"]["listOrders"]>[1], "tenantId">,
): Promise<UnfulfilledOrdersResult> {
  const { first, after, ...filters } = query;
  const limit = first ?? DEFAULT_PAGE;
  const matches: Order[] = [];
  let cursor = after;
  let scanned = 0;
  let exhausted = false;
  const factsOf = new Map<string, OrderFulfilmentFacts>();

  while (matches.length <= limit && scanned < UNFULFILLED_SCAN_CAP) {
    const response = await admin.orders.listOrders(principal, {
      ...filters,
      tenantId,
      first: Math.min(BATCH, UNFULFILLED_SCAN_CAP - scanned),
      ...(cursor === undefined ? {} : { after: cursor }),
    });
    if (response.status !== 200) return { ok: false, response };

    const batch = response.body as Paginated<Order>;
    const open = batch.items.filter((order) => isOpenOrder(order.history));
    const batchFacts = await fulfillmentFactsOf(admin, principal, tenantId, open.map(linesOfOrder));
    if (!batchFacts.ok) return { ok: false, response: batchFacts.response };

    for (const order of open) {
      const orderFacts = batchFacts.byOrder.get(order.id.toString());
      if (orderFacts === undefined) continue;
      if (inUnfulfilledView(orderFacts) && matches.length <= limit) {
        matches.push(order);
        factsOf.set(order.id.toString(), orderFacts);
      }
    }

    scanned += batch.items.length;
    cursor = batch.pageInfo.endCursor ?? cursor;
    if (batch.items.length === 0 || !batch.pageInfo.hasNextPage) {
      exhausted = true;
      break;
    }
  }

  // The facts of exactly the rows that are sent (the look-ahead row that proves a next page is not one).
  const factsOfRows = (items: readonly Order[]): ReadonlyMap<string, OrderFulfilmentFacts> =>
    new Map(
      items.flatMap((order): [string, OrderFulfilmentFacts][] => {
        const id = order.id.toString();
        const orderFacts = factsOf.get(id);
        return orderFacts === undefined ? [] : [[id, orderFacts]];
      }),
    );

  if (matches.length > limit) {
    const items = matches.slice(0, limit);
    return {
      ok: true,
      facts: factsOfRows(items),
      page: {
        items,
        pageInfo: { hasNextPage: true, endCursor: items.at(-1)?.id.toString() ?? null },
      },
    };
  }
  return {
    ok: true,
    facts: factsOfRows(matches),
    page: {
      items: [...matches],
      pageInfo: {
        hasNextPage: !exhausted,
        endCursor: exhausted ? (matches.at(-1)?.id.toString() ?? null) : (cursor ?? null),
      },
    },
  };
}
