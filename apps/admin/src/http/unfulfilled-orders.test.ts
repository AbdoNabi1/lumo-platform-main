import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { Order } from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { fakeFulfilment, groupedFulfilments } from "./testing/fulfilment-fakes";
import { listUnfulfilledOrders, UNFULFILLED_SCAN_CAP } from "./unfulfilled-orders";

beforeEach(() => {
  expect.hasAssertions();
});

const principal = { id: "staff-1", kind: "staff", roles: ["admin"] } as never;

interface Line {
  readonly ref: string;
  readonly product: string;
  readonly quantity: number;
}

/** An order as the list sees it: an id, an append-only history and its lines (default: one line of 5). */
function order(
  id: string,
  history: readonly string[] = ["created"],
  lines: readonly Line[] = [{ ref: `${id}-line`, product: "p-1", quantity: 5 }],
): Order {
  return {
    id: { toString: () => id },
    history: history.map((type) => ({ type })),
    items: lines.map((line) => ({
      id: { toString: () => line.ref },
      snapshot: { productId: line.product },
      quantity: line.quantity,
      netQuantity: line.quantity,
    })),
  } as unknown as Order;
}

/** One fulfilment of an order's default line. */
const stored = (id: string, orderId: string, status: string, quantity: number, shipped = false) =>
  fakeFulfilment({
    id,
    orderRef: orderId,
    status,
    items: [{ productRef: "p-1", quantity, orderItemRef: `${orderId}-line` }],
    ...(shipped ? { dispatchedAt: new Date("2026-12-13T10:00:00.000Z") } : {}),
  });

/** A stand-in for Orders + Fulfillment over `orders` (newest first) and every fulfilment stored. */
function adminOver(orders: readonly Order[], fulfilments: readonly FulfillmentOrder[] = []) {
  const listOrders = vi.fn(
    async (_principal: unknown, input: { first?: number; after?: string }) => {
      const start =
        input.after === undefined
          ? 0
          : orders.findIndex((o) => o.id.toString() === input.after) + 1;
      const first = input.first ?? 20;
      const items = orders.slice(start, start + first);
      const hasNextPage = start + first < orders.length;
      return {
        status: 200,
        body: {
          items,
          pageInfo: { hasNextPage, endCursor: items.at(-1)?.id.toString() ?? null },
        },
      };
    },
  );
  const allFulfillmentsOfOrders = vi.fn(
    async (_principal: unknown, input: { orderIds: readonly string[] }) =>
      groupedFulfilments(fulfilments.filter((f) => input.orderIds.includes(f.orderRef))),
  );
  return {
    admin: { orders: { listOrders, allFulfillmentsOfOrders } } as unknown as WiredAdmin,
    listOrders,
    allFulfillmentsOfOrders,
  };
}

const ids = (page: { items: readonly Order[] }) => page.items.map((o) => o.id.toString());

async function run(
  admin: WiredAdmin,
  query: { first?: number; after?: string; search?: string } = {},
) {
  const result = await listUnfulfilledOrders(admin, principal, "tenant-a", query);
  if (!result.ok) throw new Error(`unexpected failure ${JSON.stringify(result.response)}`);
  return result;
}

describe("listUnfulfilledOrders (GET /orders?fulfillment=unfulfilled) — wave 3b-1b-2", () => {
  it("lists the open orders that still have units to allocate, with their REAL facts", async () => {
    const { admin } = adminOver(
      [
        order("o1"), // no fulfilment: unfulfilled, remaining 5
        order("o2"), // everything allocated to work being prepared: in progress, nothing remaining
        order("o3"), // everything shipped
        order("o4"), // a failed fulfilment keeps its allocation: in progress, nothing remaining
        order("o5"), // 2 of 5 shipped: partially fulfilled, remaining 3
        order("o6"), // 2 of 5 allocated, none shipped: in progress, remaining 3
      ],
      [
        stored("f2", "o2", "picking_started", 5),
        stored("f3", "o3", "shipment_dispatched", 5, true),
        stored("f4", "o4", "failed", 5),
        stored("f5", "o5", "shipment_dispatched", 2, true),
        stored("f6", "o6", "created", 2),
      ],
    );

    const result = await run(admin);

    expect(ids(result.page)).toEqual(["o1", "o5", "o6"]);
    expect(result.page.pageInfo.hasNextPage).toBe(false);
    // The rows carry their real status — never a hard-coded "unfulfilled".
    expect(result.facts.get("o1")?.status).toBe("unfulfilled");
    expect(result.facts.get("o5")?.status).toBe("partially_fulfilled");
    expect(result.facts.get("o5")?.quantities.totals.shippedUnits).toBe(2);
    expect(result.facts.get("o5")?.quantities.totals.knownRemainingToAllocate).toBe(3);
    expect(result.facts.get("o6")?.status).toBe("in_progress");
    expect(result.facts.get("o6")?.quantities.totals.knownRemainingToAllocate).toBe(3);
    expect([...result.facts.keys()].sort()).toEqual(["o1", "o5", "o6"]);
  });

  it("the shared two-fulfilment fixture (2 shipped + 3 and 2 allocated, nothing remaining) is NOT listed", async () => {
    const lines: readonly Line[] = [
      { ref: "a1", product: "p-1", quantity: 5 },
      { ref: "b1", product: "p-2", quantity: 2 },
    ];
    const { admin } = adminOver(
      [order("f2-order", ["created"], lines)],
      [
        fakeFulfilment({
          id: "f-first",
          orderRef: "f2-order",
          status: "shipment_dispatched",
          items: [{ productRef: "p-1", quantity: 2, orderItemRef: "a1" }],
          dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
        }),
        fakeFulfilment({
          id: "f-second",
          orderRef: "f2-order",
          status: "picking_started",
          items: [
            { productRef: "p-1", quantity: 3, orderItemRef: "a1" },
            { productRef: "p-2", quantity: 2, orderItemRef: "b1" },
          ],
        }),
      ],
    );

    const result = await run(admin);

    expect(result.page.items).toEqual([]);
    expect(result.facts.size).toBe(0);
  });

  it("lists blocked legacy data with its warning and never a guessed remaining", async () => {
    const lines: readonly Line[] = [
      { ref: "a1", product: "p-1", quantity: 3 },
      { ref: "a2", product: "p-1", quantity: 2 },
    ];
    const { admin } = adminOver(
      [order("legacy", ["created"], lines)],
      // A ref-less consuming item of a product with TWO lines: cannot be attributed to either.
      [
        fakeFulfilment({
          id: "f-legacy",
          orderRef: "legacy",
          status: "shipment_dispatched",
          items: [{ productRef: "p-1", quantity: 2 }],
          dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
        }),
      ],
    );

    const result = await run(admin);

    expect(ids(result.page)).toEqual(["legacy"]);
    const facts = result.facts.get("legacy");
    expect(facts?.quantities.blockedProductRefs).toEqual(["p-1"]);
    expect(facts?.quantities.warnings.map((w) => w.code)).toContain("LEGACY_ITEM_AMBIGUOUS");
    expect(facts?.quantities.totals.knownRemainingToAllocate).toBe(0);
    expect(facts?.quantities.totals.remainingToAllocate).toBeNull();
  });

  it("leaves out cancelled and closed orders without asking Fulfillment about them", async () => {
    const { admin, allFulfillmentsOfOrders } = adminOver([
      order("open"),
      order("cancelled", ["created", "cancelled"]),
      order("cancelled-closed", ["created", "cancelled", "closed"]),
      order("closed", ["created", "delivered", "closed"]),
    ]);

    const result = await run(admin);

    expect(ids(result.page)).toEqual(["open"]);
    expect(allFulfillmentsOfOrders).toHaveBeenCalledTimes(1);
    expect(allFulfillmentsOfOrders.mock.calls[0]?.[1].orderIds).toEqual(["open"]);
  });

  it("fills a page from several batches of the list, newest first, one facts read per batch", async () => {
    const all = Array.from({ length: 250 }, (_, index) => order(`o${index}`));
    // every order but o1, o11, o21, … is fully allocated to work being prepared
    const allocated = all
      .filter((_, index) => index % 10 !== 1)
      .map((o) => stored(`f-${o.id.toString()}`, o.id.toString(), "created", 5));
    const { admin, listOrders, allFulfillmentsOfOrders } = adminOver(all, allocated);

    const result = await run(admin, { first: 20 });

    expect(ids(result.page)).toEqual(
      Array.from({ length: 20 }, (_, index) => `o${index * 10 + 1}`),
    );
    expect(result.page.pageInfo.hasNextPage).toBe(true);
    expect(result.page.pageInfo.endCursor).toBe("o191");
    expect(listOrders.mock.calls.length).toBeGreaterThan(1);
    expect(allFulfillmentsOfOrders).toHaveBeenCalledTimes(listOrders.mock.calls.length);
  });

  it("continues from the cursor of the last order it returned, without skipping or repeating one", async () => {
    const all = Array.from({ length: 30 }, (_, index) => order(`o${index}`));
    const { admin } = adminOver(all);

    const first = await run(admin, { first: 10 });
    const second = await run(admin, {
      first: 10,
      after: first.page.pageInfo.endCursor ?? undefined,
    });
    const third = await run(admin, {
      first: 10,
      after: second.page.pageInfo.endCursor ?? undefined,
    });

    expect([...ids(first.page), ...ids(second.page), ...ids(third.page)]).toEqual(
      all.map((o) => o.id.toString()),
    );
    expect(first.page.pageInfo.hasNextPage).toBe(true);
    expect(third.page.pageInfo.hasNextPage).toBe(false);
  });

  it(`stops after scanning ${UNFULFILLED_SCAN_CAP} orders (every one fully allocated, some partially shipped) and hands back the cursor to resume from`, async () => {
    // nothing ever matches (5 of 5 allocated or shipped), so the cap is what ends the scan
    const all = Array.from({ length: 1200 }, (_, index) => order(`o${index}`));
    const fulfilments = all.flatMap((o, index) => {
      const id = o.id.toString();
      return index % 2 === 0
        ? [stored(`f-${id}`, id, "shipment_dispatched", 5, true)]
        : [
            stored(`fa-${id}`, id, "shipment_dispatched", 2, true),
            stored(`fb-${id}`, id, "picking_started", 3),
          ];
    });
    const { admin, listOrders } = adminOver(all, fulfilments);

    const result = await run(admin, { first: 20 });

    expect(result.page.items).toEqual([]);
    expect(result.page.pageInfo.hasNextPage).toBe(true);
    expect(result.page.pageInfo.endCursor).toBe(`o${UNFULFILLED_SCAN_CAP - 1}`);
    const scanned = listOrders.mock.calls.reduce((sum, call) => sum + (call[1].first ?? 0), 0);
    expect(scanned).toBe(UNFULFILLED_SCAN_CAP);
  });

  it("the cap can end the scan with a partially fulfilled order still listed, and the cursor resumes after it", async () => {
    const all = Array.from({ length: 1200 }, (_, index) => order(`o${index}`));
    // o3 is the only order with units left (2 shipped of 5); everything else is fully allocated
    const fulfilments = all.map((o, index) =>
      index === 3
        ? stored("f-o3", "o3", "shipment_dispatched", 2, true)
        : stored(`f-${o.id.toString()}`, o.id.toString(), "created", 5),
    );
    const { admin } = adminOver(all, fulfilments);

    const result = await run(admin, { first: 20 });

    expect(ids(result.page)).toEqual(["o3"]);
    expect(result.facts.get("o3")?.status).toBe("partially_fulfilled");
    expect(result.page.pageInfo.hasNextPage).toBe(true);
    expect(result.page.pageInfo.endCursor).toBe(`o${UNFULFILLED_SCAN_CAP - 1}`);
  });

  it("passes the search through to the orders it scans", async () => {
    const { admin, listOrders } = adminOver([order("o1")]);

    await run(admin, { search: "1001" });

    expect(listOrders.mock.calls[0]?.[1]).toMatchObject({ tenantId: "tenant-a", search: "1001" });
  });

  it("answers the failure of the orders read as it is", async () => {
    const { admin } = adminOver([]);
    (admin.orders as unknown as { listOrders: unknown }).listOrders = async () => ({
      status: 500,
      body: {},
    });

    const result = await listUnfulfilledOrders(admin, principal, "tenant-a", {});

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("never lists an order as unfulfilled when Fulfillment cannot be read: it answers the failure", async () => {
    const { admin } = adminOver([order("o1")]);
    (admin.orders as unknown as { allFulfillmentsOfOrders: unknown }).allFulfillmentsOfOrders =
      async () => ({ status: 500, body: {} });

    const result = await listUnfulfilledOrders(admin, principal, "tenant-a", {});

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(500);
  });

  it("a thrown fulfilment read is a 503, never an empty or unfulfilled list", async () => {
    const { admin } = adminOver([order("o1")]);
    (admin.orders as unknown as { allFulfillmentsOfOrders: unknown }).allFulfillmentsOfOrders =
      async () => {
        throw new Error("db down");
      };

    const result = await listUnfulfilledOrders(admin, principal, "tenant-a", {});

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(503);
  });
});
