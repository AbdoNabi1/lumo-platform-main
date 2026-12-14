import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WiredAdmin } from "../composition";
import type * as ProductImages from "./product-images";
import { lineKey, resolveLineImages } from "./product-images";
import { salesAnalyticsRoutes } from "./sales-analytics-routes";
import { fakeFulfilment, groupedFulfilments, groupedLines } from "./testing/fulfilment-fakes";

vi.mock("./product-images", async (importOriginal) => ({
  ...(await importOriginal<typeof ProductImages>()),
  resolveLineImages: vi.fn(),
}));

const day = (date: string, salesMinor: number, orders: number) => ({ date, salesMinor, orders });

function summary(overrides: Record<string, unknown> = {}) {
  return {
    totalSalesMinor: 0,
    ordersCount: 0,
    averageOrderValueMinor: 0,
    daily: [],
    topProducts: [],
    otherCurrencyOrders: 0,
    openOrderIds: [],
    ...overrides,
  };
}

function report(current: Record<string, unknown>, previous: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: {
      current: summary(current),
      previous: summary(previous),
      currency: "EGP",
      timezone: "Africa/Cairo",
    },
  };
}

/** One fulfilment of the default line (`<order>-line`, product p-1) of `orderRef`. */
function stored(orderRef: string, status: string, quantity: number, shipped = false) {
  return fakeFulfilment({
    id: `f-${orderRef}-${status}-${quantity}`,
    orderRef,
    status,
    items: [{ productRef: "p-1", quantity, orderItemRef: `${orderRef}-line` }],
    ...(shipped ? { dispatchedAt: new Date("2026-10-12T10:00:00.000Z") } : {}),
  });
}

/** Every order has ONE line of `quantity` units (default 5). */
function linesOfAll(quantity = 5) {
  return vi.fn(async (_principal: unknown, input: { orderIds: readonly string[] }) =>
    groupedLines(
      Object.fromEntries(
        input.orderIds.map((id) => [
          id,
          [{ orderItemRef: `${id}-line`, productRef: "p-1", variantRef: null, quantity }],
        ]),
      ),
    ),
  );
}

const SHOP = { currency: "EGP", timezone: "Africa/Cairo" };

function adminWith(parts: {
  getStoreRegion?: ReturnType<typeof vi.fn>;
  salesReport?: ReturnType<typeof vi.fn>;
  allFulfillmentsOfOrders?: ReturnType<typeof vi.fn>;
  orderLinesOfOrders?: ReturnType<typeof vi.fn>;
}) {
  return {
    orders: {
      salesReport: parts.salesReport ?? vi.fn().mockResolvedValue(report({})),
      allFulfillmentsOfOrders:
        parts.allFulfillmentsOfOrders ?? vi.fn().mockResolvedValue(groupedFulfilments([])),
      orderLinesOfOrders: parts.orderLinesOfOrders ?? linesOfAll(),
    },
    tenancy: {
      getStoreRegion:
        parts.getStoreRegion ?? vi.fn().mockResolvedValue({ status: 200, body: SHOP }),
    },
    mediaImages: {},
    publicReads: {},
  } as unknown as WiredAdmin;
}

interface SalesBody {
  readonly currency: string;
  readonly timezone: string;
  readonly range: unknown;
  readonly previousRange: unknown;
  readonly current: {
    readonly ordersToFulfill: number;
    readonly ordersToFulfillNeedReview: number;
    readonly topProducts: readonly { readonly imageUrl: string | null }[];
  };
  readonly previous: unknown;
  readonly error: { readonly code: string };
}

/** 22:30 UTC on Oct 12 is already Oct 13 in the default shop zone (Africa/Cairo). */
const NOW = new Date("2026-10-12T22:30:00Z");

const principal = { id: "staff-1", kind: "staff", roles: ["admin"] };

async function invoke(admin: WiredAdmin, query: Record<string, string | undefined>) {
  const route = salesAnalyticsRoutes(admin, { now: () => NOW }).find(
    (r) => r.path === "/analytics/sales",
  );
  if (route === undefined) throw new Error("no /analytics/sales route");
  return (await route.handle({
    body: undefined,
    params: undefined,
    query,
    context: { tenantId: "tenant-a", principal, requestId: "req-1" },
  } as never)) as { status: number; body: SalesBody };
}

beforeEach(() => {
  vi.mocked(resolveLineImages).mockReset();
  vi.mocked(resolveLineImages).mockResolvedValue(new Map());
});

describe("GET /analytics/sales", () => {
  it("is a versioned staff route that needs orders:read", () => {
    const route = salesAnalyticsRoutes(adminWith({})).find((r) => r.path === "/analytics/sales");

    expect(route?.method).toBe("GET");
    expect(route?.permission).toBe("orders:read");
  });

  it("asks the controller for the range in the caller's own tenant, in the shop's zone and currency", async () => {
    const salesReport = vi.fn().mockResolvedValue(report({}));
    const getStoreRegion = vi.fn().mockResolvedValue({ status: 200, body: SHOP });

    await invoke(adminWith({ salesReport, getStoreRegion }), {
      from: "2026-10-06",
      to: "2026-10-13",
    });

    expect(getStoreRegion).toHaveBeenCalledWith(principal, "tenant-a");
    expect(salesReport).toHaveBeenCalledWith(principal, {
      tenantId: "tenant-a",
      from: "2026-10-06",
      to: "2026-10-13",
      previous: { from: "2026-09-29", to: "2026-10-06" },
      ...SHOP,
    });
  });

  it("answers a failed read of the shop's zone as it is, and reads no orders", async () => {
    const salesReport = vi.fn();

    const response = await invoke(
      adminWith({
        salesReport,
        getStoreRegion: vi.fn().mockResolvedValue({ status: 500, body: { message: "down" } }),
      }),
      { from: "2026-10-06", to: "2026-10-13" },
    );

    expect(response.status).toBe(500);
    expect(salesReport).not.toHaveBeenCalled();
  });

  it("answers both ranges, the shop's currency and zone, and the ranges themselves", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(
          report(
            {
              totalSalesMinor: 300,
              ordersCount: 2,
              averageOrderValueMinor: 150,
              daily: [day("2026-10-12", 300, 2)],
            },
            {
              totalSalesMinor: 200,
              ordersCount: 1,
              averageOrderValueMinor: 200,
              daily: [day("2026-10-11", 200, 1)],
            },
          ),
        ),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(200);
    expect(response.body.currency).toBe("EGP");
    expect(response.body.timezone).toBe("Africa/Cairo");
    expect(response.body.range).toEqual({ from: "2026-10-12", to: "2026-10-13" });
    expect(response.body.previousRange).toEqual({ from: "2026-10-11", to: "2026-10-12" });
    expect(response.body.current).toMatchObject({
      totalSalesMinor: 300,
      ordersCount: 2,
      averageOrderValueMinor: 150,
      daily: [day("2026-10-12", 300, 2)],
    });
    expect(response.body.previous).toMatchObject({
      totalSalesMinor: 200,
      ordersCount: 1,
      daily: [day("2026-10-11", 200, 1)],
    });
  });

  it("counts as 'to fulfill' the open orders with units still to allocate (remainingToAllocate > 0)", async () => {
    const allFulfillmentsOfOrders = vi.fn().mockResolvedValue(
      groupedFulfilments([
        stored("o2", "created", 5), // everything allocated to work in progress: nothing left
        stored("o3", "shipment_dispatched", 5, true), // everything shipped
        stored("o5", "failed", 5), // a failed fulfilment keeps its allocation: nothing left
        stored("o6", "shipment_dispatched", 2, true), // 2 shipped of 5: 3 left
        stored("o7", "created", 2), // 2 allocated of 5: 3 left
      ]),
    );

    const response = await invoke(
      adminWith({
        salesReport: vi
          .fn()
          .mockResolvedValue(report({ openOrderIds: ["o1", "o2", "o3", "o4", "o5", "o6", "o7"] })),
        allFulfillmentsOfOrders,
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    // o1 and o4 never got a fulfilment; o6 and o7 still have 3 units each to allocate
    expect(response.body.current.ordersToFulfill).toBe(4);
    expect(response.body.current.ordersToFulfillNeedReview).toBe(0);
  });

  it("counts blocked legacy orders separately (never a guessed remaining, never a false zero)", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ["o1", "o2"] })),
        // o1 has two lines of one product and a ref-less shipped legacy item: cannot be attributed.
        orderLinesOfOrders: vi.fn().mockResolvedValue(
          groupedLines({
            o1: [
              { orderItemRef: "a1", productRef: "p-1", variantRef: null, quantity: 3 },
              { orderItemRef: "a2", productRef: "p-1", variantRef: null, quantity: 2 },
            ],
            o2: [{ orderItemRef: "o2-line", productRef: "p-1", variantRef: null, quantity: 5 }],
          }),
        ),
        allFulfillmentsOfOrders: vi.fn().mockResolvedValue(
          groupedFulfilments([
            fakeFulfilment({
              id: "f-legacy",
              orderRef: "o1",
              status: "shipment_dispatched",
              items: [{ productRef: "p-1", quantity: 2 }],
              dispatchedAt: new Date("2026-10-12T10:00:00.000Z"),
            }),
          ]),
        ),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.body.current.ordersToFulfill).toBe(1);
    expect(response.body.current.ordersToFulfillNeedReview).toBe(1);
  });

  it("shows zero to fulfill when there are no open orders, without asking Orders or Fulfillment", async () => {
    const allFulfillmentsOfOrders = vi.fn();
    const orderLinesOfOrders = vi.fn();

    const response = await invoke(adminWith({ allFulfillmentsOfOrders, orderLinesOfOrders }), {
      from: "2026-10-12",
      to: "2026-10-13",
    });

    expect(response.body.current.ordersToFulfill).toBe(0);
    expect(response.body.current.ordersToFulfillNeedReview).toBe(0);
    expect(allFulfillmentsOfOrders).not.toHaveBeenCalled();
    expect(orderLinesOfOrders).not.toHaveBeenCalled();
  });

  it("reads the lines and the fulfilments in batches of 500 however many orders are open", async () => {
    const ids = Array.from({ length: 1200 }, (_, index) => `o${index}`);
    const allFulfillmentsOfOrders = vi.fn().mockResolvedValue(groupedFulfilments([]));
    const orderLinesOfOrders = linesOfAll();

    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ids })),
        allFulfillmentsOfOrders,
        orderLinesOfOrders,
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(allFulfillmentsOfOrders.mock.calls.map((call) => call[1].orderIds.length)).toEqual([
      500, 500, 200,
    ]);
    expect(orderLinesOfOrders.mock.calls.map((call) => call[1].orderIds.length)).toEqual([
      500, 500, 200,
    ]);
    expect(response.body.current.ordersToFulfill).toBe(1200);
  });

  it("never shows a made-up count when Fulfillment cannot be read: it answers the failure", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ["o1"] })),
        allFulfillmentsOfOrders: vi
          .fn()
          .mockResolvedValue({ status: 500, body: { message: "down" } }),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(500);
  });

  it("never shows a made-up count when the order lines cannot be read: it answers the failure", async () => {
    const allFulfillmentsOfOrders = vi.fn();

    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ["o1"] })),
        orderLinesOfOrders: vi.fn().mockResolvedValue({ status: 500, body: { message: "down" } }),
        allFulfillmentsOfOrders,
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(500);
    expect(allFulfillmentsOfOrders).not.toHaveBeenCalled();
  });

  it("an order the lines read does not answer for fails the card instead of dropping out of the count", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ["o1", "o2"] })),
        orderLinesOfOrders: vi.fn().mockResolvedValue(
          groupedLines({
            o1: [{ orderItemRef: "o1-line", productRef: "p-1", variantRef: null, quantity: 5 }],
          }),
        ),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(503);
  });

  it("a thrown fulfilment read fails the card (503), never a zero", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue(report({ openOrderIds: ["o1"] })),
        allFulfillmentsOfOrders: vi.fn().mockRejectedValue(new Error("db down")),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(503);
  });

  it("does not hand the open order ids to the browser", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi
          .fn()
          .mockResolvedValue(report({ openOrderIds: ["o1"] }, { openOrderIds: ["o9"] })),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(JSON.stringify(response.body)).not.toContain("openOrderIds");
    expect(JSON.stringify(response.body)).not.toContain("o1");
  });

  it("puts the picture on each top product through the batched image lookup", async () => {
    vi.mocked(resolveLineImages).mockResolvedValue(
      new Map([
        [
          lineKey("p-1", "v-1"),
          { id: "img-1", url: "https://cdn.example/1.jpg", alt: null, width: 10, height: 10 },
        ],
      ]) as never,
    );
    const top = (productRef: string, variantRef: string | null) => ({
      productRef,
      variantRef,
      name: productRef,
      variantTitle: null,
      quantity: 1,
      salesMinor: 1,
    });

    const response = await invoke(
      adminWith({
        salesReport: vi
          .fn()
          .mockResolvedValue(report({ topProducts: [top("p-1", "v-1"), top("p-2", null)] })),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(resolveLineImages).toHaveBeenCalledTimes(1);
    expect(vi.mocked(resolveLineImages).mock.calls[0]?.[1]).toBe("tenant-a");
    expect(vi.mocked(resolveLineImages).mock.calls[0]?.[2]).toEqual([
      { productId: "p-1", variantId: "v-1" },
      { productId: "p-2", variantId: null },
    ]);
    expect(response.body.current.topProducts.map((product) => product.imageUrl)).toEqual([
      "https://cdn.example/1.jpg",
      null,
    ]);
  });

  it.each([
    ["today", { from: "2026-10-13", to: "2026-10-14" }, { from: "2026-10-12", to: "2026-10-13" }],
    [
      "yesterday",
      { from: "2026-10-12", to: "2026-10-13" },
      { from: "2026-10-11", to: "2026-10-12" },
    ],
    ["7d", { from: "2026-10-07", to: "2026-10-14" }, { from: "2026-09-30", to: "2026-10-07" }],
    ["30d", { from: "2026-09-14", to: "2026-10-14" }, { from: "2026-08-15", to: "2026-09-14" }],
    // Month to date is compared with the same days of last month, as Shopify does.
    ["month", { from: "2026-10-01", to: "2026-10-14" }, { from: "2026-09-01", to: "2026-09-14" }],
  ])(
    "resolves range=%s against today in the shop's zone (Oct 13 in Cairo)",
    async (range, expected, previous) => {
      const salesReport = vi.fn().mockResolvedValue(report({}));

      const response = await invoke(adminWith({ salesReport }), { range });

      expect(salesReport).toHaveBeenCalledWith(principal, {
        tenantId: "tenant-a",
        ...expected,
        previous,
        ...SHOP,
      });
      expect(response.body.range).toEqual(expected);
      expect(response.body.previousRange).toEqual(previous);
    },
  );

  it("uses the shop's zone, not UTC, to decide what today is", async () => {
    const salesReport = vi.fn().mockResolvedValue(report({}));
    const getStoreRegion = vi
      .fn()
      .mockResolvedValue({ status: 200, body: { currency: "USD", timezone: "UTC" } });

    await invoke(adminWith({ salesReport, getStoreRegion }), { range: "today" });

    expect(salesReport).toHaveBeenCalledWith(principal, {
      tenantId: "tenant-a",
      from: "2026-10-12",
      to: "2026-10-13",
      previous: { from: "2026-10-11", to: "2026-10-12" },
      currency: "USD",
      timezone: "UTC",
    });
  });

  it("lets a preset win over an explicit from and to", async () => {
    const salesReport = vi.fn().mockResolvedValue(report({}));

    await invoke(adminWith({ salesReport }), {
      range: "today",
      from: "2020-01-01",
      to: "2020-02-01",
    });

    expect(salesReport).toHaveBeenCalledWith(
      principal,
      expect.objectContaining({ from: "2026-10-13" }),
    );
  });

  it("answers 400 for a preset it does not know", async () => {
    const salesReport = vi.fn();

    const response = await invoke(adminWith({ salesReport }), { range: "90d" });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("INVALID_RANGE");
    expect(salesReport).not.toHaveBeenCalled();
  });

  it.each([
    ["no range", {}],
    ["a missing end", { from: "2026-10-06" }],
    ["a malformed date", { from: "6/10/2026", to: "2026-10-13" }],
    ["an end before the start", { from: "2026-10-13", to: "2026-10-06" }],
    ["an empty range", { from: "2026-10-13", to: "2026-10-13" }],
    ["more than 366 days", { from: "2025-10-11", to: "2026-10-13" }],
  ])("answers 400 for %s and reads nothing", async (_label, query) => {
    const salesReport = vi.fn();

    const response = await invoke(adminWith({ salesReport }), query);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("INVALID_RANGE");
    expect(salesReport).not.toHaveBeenCalled();
  });

  it("answers the controller's refusal as it is (a 403 stays a 403)", async () => {
    const response = await invoke(
      adminWith({
        salesReport: vi.fn().mockResolvedValue({ status: 403, body: { code: "FORBIDDEN" } }),
      }),
      { from: "2026-10-12", to: "2026-10-13" },
    );

    expect(response.status).toBe(403);
  });
});
