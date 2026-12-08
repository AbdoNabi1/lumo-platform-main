import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JsonEventSerializer } from "@platform/domain-events";
import { wireOrders, type OrderController } from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { orderOperationsRoutes } from "./order-operations-routes";
import { adminStaff, buildOrdersAdmin, callRoute, HARNESS_NOW } from "./testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * BC-I2: the Unpaid / partially-refunded predicates read the refund-ID query INSIDE `list()`. When that
 * query fails every list entry point answers the same generic flat 503 — no rows, no cause — instead of the
 * generic 500. The graph below is the real Orders wiring over the real `PrismaOrderRepository`; only the
 * database client is a fake whose refund-ID query (`$queryRaw`) rejects.
 */
const CAUSE = "connection refused: db password hunter2";

function failingDatabase() {
  const orderReads: string[] = [];
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => () => {
          if (model === "order" && method === "findMany") orderReads.push(method);
          return Promise.resolve(method === "findMany" ? [] : null);
        },
      },
    );
  const tx = new Proxy(
    { $queryRaw: () => Promise.reject(new Error(CAUSE)), $executeRaw: () => Promise.resolve(1) },
    {
      get: (target, key: string) =>
        key in target ? (target as Record<string, unknown>)[key] : delegate(key),
    },
  );
  const prisma = new Proxy(
    { $transaction: (fn: (client: unknown) => Promise<unknown>) => fn(tx) },
    {
      get: (target, key: string) =>
        key in target ? (target as Record<string, unknown>)[key] : delegate(key),
    },
  );
  return { prisma, orderReads };
}

/** The harness graph with its order controller swapped for the real Prisma-backed one over the fake client. */
function adminOverFailingRefundIdQuery() {
  const { prisma, orderReads } = failingDatabase();
  let n = 0;
  const wired = wireOrders({
    serializer: new JsonEventSerializer(),
    idGenerator: {
      generate: () => `00000000-0000-7000-8000-${(n += 1).toString().padStart(12, "0")}`,
    },
    clock: { now: () => HARNESS_NOW },
    prisma: prisma as never,
  });
  const admin = buildOrdersAdmin();
  (admin.orders as unknown as { orders: OrderController }).orders = wired.orders;
  return { admin, orderReads };
}

const list = (admin: WiredAdmin, query: Record<string, unknown>) =>
  callRoute(adminRoutes(admin), "GET", "/orders", { query });
const exportRows = (admin: WiredAdmin, query: Record<string, unknown>) =>
  callRoute(orderOperationsRoutes(admin), "GET", "/orders/export-rows", { query });

function expectGeneric503(response: { readonly status: number; readonly body: unknown }): void {
  expect(response.status).toBe(503);
  expect(JSON.stringify(response.body)).not.toContain("hunter2");
  expect(response.body).not.toHaveProperty("items");
  expect(response.body).toMatchObject({ code: "UNEXPECTED", retryable: true });
}

const ENTRIES = [
  ["the Unpaid view", () => ({ view: "unpaid" }), "list"],
  ["the partially-refunded filter", () => ({ paymentStatus: "partially_refunded" }), "list"],
  [
    "the Unpaid view paginated by lifecycle status",
    () => ({ view: "unpaid", status: "paid" }),
    "list",
  ],
  [
    "the partially-refunded filter paginated by lifecycle status",
    () => ({ paymentStatus: "partially_refunded", status: "paid" }),
    "list",
  ],
  [
    "the Unfulfilled scan with the partially-refunded filter",
    () => ({ view: "unfulfilled", paymentStatus: "partially_refunded" }),
    "list",
  ],
  ["the export of the Unpaid view", () => ({ view: "unpaid", first: 50 }), "export"],
  [
    "the export of the partially-refunded filter",
    () => ({ paymentStatus: "partially_refunded", first: 50 }),
    "export",
  ],
] as const;

describe("list entry points when the refund-ID query fails (Prisma seam)", () => {
  it.each(ENTRIES)("%s answers a generic 503 with no rows", async (_name, query, entry) => {
    const { admin, orderReads } = adminOverFailingRefundIdQuery();

    const response = await (entry === "list" ? list : exportRows)(admin, query());

    expectGeneric503(response);
    expect(orderReads).toEqual([]);
  });

  it("does not turn the failure into an empty list for a list that needs no refund facts", async () => {
    const { admin } = adminOverFailingRefundIdQuery();
    const response = await list(admin, {});
    expect(response.status).toBe(200);
    expect((response.body as { items: unknown[] }).items).toEqual([]);
  });
});

describe("list entry points when the controller answers an equivalent non-200", () => {
  const answers = [
    ["500", { status: 500, body: { message: CAUSE } }],
    ["422", { status: 422, body: { message: CAUSE } }],
    [
      "503 carrying the cause",
      { status: 503, body: { code: "REFUND_FACTS_UNAVAILABLE", message: CAUSE } },
    ],
  ] as const;

  it.each(answers)("a %s answer to a predicate list is the generic 503", async (_name, answer) => {
    for (const [, query, entry] of ENTRIES) {
      const admin = buildOrdersAdmin();
      const controller = (admin.orders as unknown as { orders: OrderController }).orders;
      vi.spyOn(controller, "listOrders").mockResolvedValue(answer);

      expectGeneric503(await (entry === "list" ? list : exportRows)(admin, query()));
    }
  });

  it("a rejection of a predicate list is the generic 503", async () => {
    for (const [, query, entry] of ENTRIES) {
      const admin = buildOrdersAdmin();
      const controller = (admin.orders as unknown as { orders: OrderController }).orders;
      vi.spyOn(controller, "listOrders").mockRejectedValue(new Error(CAUSE));

      expectGeneric503(await (entry === "list" ? list : exportRows)(admin, query()));
    }
  });

  it("keeps a viewer's 403 and does not touch the controller", async () => {
    const admin = buildOrdersAdmin();
    const controller = (admin.orders as unknown as { orders: OrderController }).orders;
    const listed = vi.spyOn(controller, "listOrders");
    const response = await callRoute(
      adminRoutes(admin),
      "GET",
      "/orders",
      { query: { view: "unpaid" } },
      { ...adminStaff, roles: [] },
    );
    expect(response.status).toBe(403);
    expect(listed).not.toHaveBeenCalled();
  });

  it("a rejection of a list with no refund predicate is not rewritten", async () => {
    const admin = buildOrdersAdmin();
    const controller = (admin.orders as unknown as { orders: OrderController }).orders;
    vi.spyOn(controller, "listOrders").mockRejectedValue(new Error("pool exhausted"));
    await expect(list(admin, {})).rejects.toThrow("pool exhausted");
  });
});
