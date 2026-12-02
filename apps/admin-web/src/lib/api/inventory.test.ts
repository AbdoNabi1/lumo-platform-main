import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: jwtVerifyMock,
}));

const {
  fetchAdjustments,
  fetchStockLevels,
  fetchWarehouses,
  receiveStock,
  adjustStock,
  reserveStock,
  releaseReservation,
  commitReservation,
  transferStock,
  registerWarehouse,
  deactivateWarehouse,
} = await import("./inventory");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  cookiesMock.mockResolvedValue({ get: () => undefined });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

/**
 * T5.5's 8 Inventory/Warehouse write functions. None of their handlers map the response through a
 * DTO (see `inventory.ts`'s own doc comment above `isUnknown`), so every one of these asserts the
 * request shape only (path, method, body, idempotency header) plus the ok mapping — same discipline
 * `fulfillment.test.ts`'s T5.4 write-function tests use.
 */
describe("T5.5 inventory/warehouse write functions", () => {
  function stubOk(body: unknown = {}): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  function requestOf(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
    return fetchMock.mock.calls[0] as [string, RequestInit];
  }

  it("receiveStock posts productId/warehouseId/quantity to /inventory/receive", async () => {
    const fetchMock = stubOk();
    const input = { productId: "product-1", warehouseId: "warehouse-1", quantity: 10 };
    const result = await receiveStock(input, "key-1");

    expect(result.outcome).toBe("ok");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/receive");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(input);
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
  });

  it("adjustStock posts productId/warehouseId/onHand to /inventory/adjust", async () => {
    const fetchMock = stubOk();
    const input = { productId: "product-1", warehouseId: "warehouse-1", onHand: 0 };
    await adjustStock(input, "key-2");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/adjust");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("reserveStock posts to /inventory/reserve and still sends the idempotency header even though the route itself is not idempotent", async () => {
    const fetchMock = stubOk();
    const input = {
      productId: "product-1",
      warehouseId: "warehouse-1",
      quantity: 3,
      reference: "order-1",
    };
    await reserveStock(input, "key-3");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/reserve");
    expect(JSON.parse(init.body as string)).toEqual(input);
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-3");
  });

  it("releaseReservation posts productId/warehouseId/reservationId to /inventory/release", async () => {
    const fetchMock = stubOk();
    const input = { productId: "product-1", warehouseId: "warehouse-1", reservationId: "res-1" };
    await releaseReservation(input, "key-4");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/release");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("commitReservation posts productId/warehouseId/reservationId to /inventory/commit", async () => {
    const fetchMock = stubOk();
    const input = { productId: "product-1", warehouseId: "warehouse-1", reservationId: "res-1" };
    await commitReservation(input, "key-5");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/commit");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("transferStock posts productId/sourceWarehouseId/destinationWarehouseId/quantity to /inventory/transfer", async () => {
    const fetchMock = stubOk();
    const input = {
      productId: "product-1",
      sourceWarehouseId: "warehouse-1",
      destinationWarehouseId: "warehouse-2",
      quantity: 5,
    };
    await transferStock(input, "key-6");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/inventory/transfer");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("registerWarehouse posts code/name to /warehouses", async () => {
    const fetchMock = stubOk();
    const input = { code: "WH-1", name: "Main warehouse" };
    await registerWarehouse(input, "key-7");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/warehouses");
    expect(JSON.parse(init.body as string)).toEqual(input);
  });

  it("deactivateWarehouse posts to /warehouses/:warehouseId/deactivate with no body", async () => {
    const fetchMock = stubOk();
    await deactivateWarehouse("warehouse-1", "key-8");

    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/warehouses/warehouse-1/deactivate");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-8");
  });

  it("maps a 403 to forbidden", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(403, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await adjustStock(
      { productId: "product-1", warehouseId: "warehouse-1", onHand: 0 },
      "key-9",
    );
    expect(result).toEqual({ outcome: "forbidden" });
  });
});

describe("Plan 2B-1 stock per variant", () => {
  function stubOk(body: unknown = {}): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  it("receiveStock sends the variant when one is named", async () => {
    const fetchMock = stubOk();
    await receiveStock(
      { productId: "p1", variantId: "v-m", warehouseId: "w1", quantity: 5 },
      "key-1",
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      productId: "p1",
      variantId: "v-m",
      warehouseId: "w1",
      quantity: 5,
    });
  });

  it("adjustStock sends the variant when one is named", async () => {
    const fetchMock = stubOk();
    await adjustStock({ productId: "p1", variantId: "v-l", warehouseId: "w1", onHand: 9 }, "key-2");
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ variantId: "v-l", onHand: 9 });
  });

  it("fetchWarehouses reads GET /warehouses?first=100 and returns the page's items", async () => {
    const items = [
      { id: "w1", code: "MAIN", name: "Main warehouse", status: "active" },
      { id: "w2", code: "ALEX", name: "Alexandria", status: "active" },
    ];
    const fetchMock = stubOk({ items, pageInfo: { hasNextPage: false, endCursor: null } });

    const result = await fetchWarehouses();

    expect(result).toEqual({ outcome: "ok", items });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://runtime.test/api/v1/warehouses?first=100");
    expect(init.method ?? "GET").toBe("GET");
  });

  it("fetchWarehouses maps a 401 to unauthorized and a 500 to error", async () => {
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(401, {})));
    expect(await fetchWarehouses()).toEqual({ outcome: "unauthorized" });

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, { message: "boom" })));
    expect((await fetchWarehouses()).outcome).toBe("error");
  });
});

const cell = { itemId: "i1", warehouseId: "w1", onHand: 10, reserved: 3, available: 7 };
const row = {
  productId: "p1",
  variantId: "v1",
  productTitle: "Tee",
  variantTitle: "Blue / M",
  sku: "TEE-BLU-M",
  imageUrl: null,
  tracksInventory: true,
  inventoryPolicy: "deny",
  productStatus: "published",
  levels: [cell],
  totals: { onHand: 10, reserved: 3, available: 7 },
};
const levelsPage = {
  items: [row],
  unassignedLevels: [],
  locations: [{ id: "w1", name: "Main shop", status: "active" }],
  pageInfo: { hasNextPage: false, endCursor: null },
};

describe("T5 stock reads", () => {
  function stubBody(status: number, body: unknown): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(status, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  it("fetchStockLevels builds first/after/query/warehouseId and tracked=true only when true", async () => {
    expect.hasAssertions();
    const fetchMock = stubBody(200, levelsPage);

    const result = await fetchStockLevels({
      first: 50,
      after: "v0",
      query: "blue tee",
      warehouseId: "w1",
      tracked: true,
    });
    expect(result.outcome).toBe("ok");
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/inventory/levels");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      first: "50",
      after: "v0",
      query: "blue tee",
      warehouseId: "w1",
      tracked: "true",
    });

    await fetchStockLevels({ first: 50 });
    const [secondUrl] = fetchMock.mock.calls[1] as [string];
    expect(new URL(secondUrl).searchParams.has("tracked")).toBe(false);
    expect(secondUrl).toBe("http://runtime.test/api/v1/inventory/levels?first=50");

    await fetchStockLevels({});
    expect((fetchMock.mock.calls[2] as [string])[0]).toBe(
      "http://runtime.test/api/v1/inventory/levels",
    );
  });

  it("returns the page as ok with items, unassignedLevels, locations and pageInfo", async () => {
    expect.hasAssertions();
    stubBody(200, levelsPage);
    const result = await fetchStockLevels({});
    expect(result).toEqual({ outcome: "ok", ...levelsPage });
  });

  it("401/403 → unauthorized", async () => {
    expect.hasAssertions();
    stubBody(401, {});
    expect(await fetchStockLevels({})).toEqual({ outcome: "unauthorized" });
    stubBody(403, {});
    expect(await fetchStockLevels({})).toEqual({ outcome: "unauthorized" });
  });

  it("500 and malformed body → error, never an ok page", async () => {
    expect.hasAssertions();
    stubBody(500, { message: "boom" });
    const failed = await fetchStockLevels({});
    expect(failed.outcome).toBe("error");

    stubBody(404, {});
    expect((await fetchStockLevels({})).outcome).toBe("error");

    for (const malformed of [
      null,
      {},
      { ...levelsPage, items: "nope" },
      { ...levelsPage, locations: undefined },
      { ...levelsPage, unassignedLevels: [{ itemId: 1 }] },
      { ...levelsPage, pageInfo: { hasNextPage: "yes", endCursor: null } },
      { ...levelsPage, items: [{ ...row, levels: [{ ...cell, available: "7" }] }] },
      { ...levelsPage, items: [{ ...row, productStatus: "weird" }] },
    ]) {
      stubBody(200, malformed);
      const result = await fetchStockLevels({});
      expect(result.outcome).toBe("error");
    }
  });

  it("fetchAdjustments builds productId/variantId/warehouseId/first/after", async () => {
    expect.hasAssertions();
    const entry = {
      id: "h1",
      createdAt: "2026-12-02T10:00:00.000Z",
      kind: "adjust",
      reason: "damaged",
      delta: -2,
      onHandAfter: 8,
      reservedAfter: 3,
      warehouseId: "w1",
      productId: "p1",
      variantId: "v1",
      note: null,
      actorLabel: "Amira",
    };
    const body = { items: [entry], pageInfo: { hasNextPage: true, endCursor: "c1" } };
    const fetchMock = stubBody(200, body);

    const result = await fetchAdjustments({
      productId: "p1",
      variantId: "v1",
      warehouseId: "w1",
      first: 20,
      after: "c0",
    });
    expect(result).toEqual({ outcome: "ok", ...body });
    const [url] = fetchMock.mock.calls[0] as [string];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/inventory/adjustments");
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      productId: "p1",
      variantId: "v1",
      warehouseId: "w1",
      first: "20",
      after: "c0",
    });

    stubBody(401, {});
    expect(await fetchAdjustments({})).toEqual({ outcome: "unauthorized" });
    stubBody(200, { items: [{ ...entry, reason: "because" }], pageInfo: body.pageInfo });
    expect((await fetchAdjustments({})).outcome).toBe("error");
    stubBody(500, {});
    expect((await fetchAdjustments({})).outcome).toBe("error");
  });

  it("AdjustStockInput forbids onHand together with delta (@ts-expect-error)", async () => {
    expect.hasAssertions();
    const fetchMock = stubBody(200, {});
    const base = { productId: "p1", variantId: "v1", warehouseId: "w1" };
    // exactly one quantity field compiles
    await adjustStock({ ...base, onHand: 5 }, "k1");
    await adjustStock({ ...base, available: 5, reason: "count", note: "shelf count" }, "k2");
    await adjustStock({ ...base, delta: -2, reason: "damaged" }, "k3");
    // @ts-expect-error — onHand and delta together do not type-check
    await adjustStock({ ...base, onHand: 5, delta: 1 }, "k4");
    // @ts-expect-error — no quantity at all does not type-check
    await adjustStock({ ...base }, "k5");
    const [, init] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ ...base, delta: -2, reason: "damaged" });
  });
});
