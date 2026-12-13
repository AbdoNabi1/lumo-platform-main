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
  fetchFulfillmentByOrder,
  createFulfillment,
  advanceFulfillment,
  reserveFulfillment,
  markFulfillmentShipped,
  recordFulfillmentWebhook,
} = await import("./fulfillment");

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

const fulfillmentDetail = {
  id: "fulfillment-1",
  orderRef: "order-1",
  status: "created",
  items: [{ productRef: "product-1", quantity: 2 }],
  carrier: null,
  carrierShipmentId: null,
  trackingNumber: null,
  deliveredAt: null,
  packages: [],
};

describe("fetchFulfillmentByOrder", () => {
  it("returns the ok outcome with the fulfillment for a successful response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, fulfillmentDetail));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchFulfillmentByOrder("order-1");
    expect(result).toEqual({ outcome: "ok", fulfillment: fulfillmentDetail });
  });

  it("maps a 404 to not_found (no fulfillment opened for this order)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(404, { code: "NOT_FOUND" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchFulfillmentByOrder("order-1");
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("maps a 401 to unauthorized", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(401, {}));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchFulfillmentByOrder("order-1");
    expect(result).toEqual({ outcome: "unauthorized" });
  });
});

/**
 * T5.4's 5 fulfillment write functions. None of their handlers map the response through a DTO
 * (see `fulfillment.ts`'s own doc comment above `isUnknown`), so every one of these asserts the
 * request shape only (path, method, body, idempotency header) plus the ok mapping — same
 * discipline `returns.test.ts`'s T5.3 write-function tests use.
 */
describe("T5.4 fulfillment write functions", () => {
  function stubOk(body: unknown = {}): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  function requestOf(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
    return fetchMock.mock.calls[0] as [string, RequestInit];
  }

  it("createFulfillment posts to /fulfillments with orderRef and items", async () => {
    const fetchMock = stubOk();
    const input = { orderRef: "order-1", items: [{ productRef: "product-1", quantity: 2 }] };
    const result = await createFulfillment(input, "key-1");

    expect(result.outcome).toBe("ok");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/fulfillments");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(input);
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
  });

  it("createFulfillment sends the order-line refs it is given, and only those (wave 3b-1b, R4)", async () => {
    const fetchMock = stubOk();
    const input = {
      orderRef: "order-1",
      items: [
        { productRef: "product-1", quantity: 1, orderItemRef: "line-1", variantRef: "variant-1" },
        { productRef: "product-2", quantity: 3, orderItemRef: "line-2" },
      ],
    };
    await createFulfillment(input, "key-1");

    const body = JSON.parse(requestOf(fetchMock)[1].body as string) as typeof input;
    expect(body).toEqual(input);
    expect(Object.keys(body.items[1] as object)).not.toContain("variantRef");
  });

  it("advanceFulfillment posts toStatus to /fulfillments/:id/transitions", async () => {
    const fetchMock = stubOk();
    await advanceFulfillment("fulfillment-1", "cancelled", "key-2");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/fulfillments/fulfillment-1/transitions");
    expect(JSON.parse(init.body as string)).toEqual({ toStatus: "cancelled" });
  });

  it("reserveFulfillment posts to /fulfillments/:id/reserve with no body but the idempotency header even though the route itself is not idempotent", async () => {
    const fetchMock = stubOk();
    await reserveFulfillment("fulfillment-1", "key-3");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/fulfillments/fulfillment-1/reserve");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-3");
  });

  it('the generic fake "request shipment" client is gone (its route answers 409 SHIPMENT_PROVIDER_UNAVAILABLE)', async () => {
    const exported: Record<string, unknown> = await import("./fulfillment");
    expect(exported["shipFulfillment"]).toBeUndefined();
  });

  it("markFulfillmentShipped posts the optional hand-off facts to /fulfillments/:id/mark-shipped", async () => {
    const fetchMock = stubOk({
      fulfillmentOrderId: "fulfillment-1",
      status: "shipment_dispatched",
    });
    const result = await markFulfillmentShipped(
      "fulfillment-1",
      { carrierName: "Local Courier", trackingNumber: "TRK 1", trackingUrl: "https://c.example/1" },
      "key-4",
    );

    expect(result.outcome).toBe("ok");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/fulfillments/fulfillment-1/mark-shipped");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      carrierName: "Local Courier",
      trackingNumber: "TRK 1",
      trackingUrl: "https://c.example/1",
    });
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-4");
  });

  it("markFulfillmentShipped with nothing to add still sends a JSON object (never a bodiless request)", async () => {
    const fetchMock = stubOk();
    await markFulfillmentShipped("fulfillment-1", {}, "key-4b");
    const [, init] = requestOf(fetchMock);
    expect(JSON.parse(init.body as string)).toEqual({});
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
  });

  it("markFulfillmentShipped encodes the fulfilment id in the path", async () => {
    const fetchMock = stubOk();
    await markFulfillmentShipped("a/b c", {}, "key-4c");
    expect(requestOf(fetchMock)[0]).toBe(
      "http://runtime.test/api/v1/fulfillments/a%2Fb%20c/mark-shipped",
    );
  });

  it.each([
    "SHIPMENT_PROVIDER_UNAVAILABLE",
    "CARRIER_MANAGED",
    "ALREADY_SHIPPED",
    "FULFILLMENT_NOT_SHIPPABLE",
    "PAYMENT_REFUNDED",
    "ORDER_NOT_OPEN",
  ])(
    "markFulfillmentShipped surfaces a 409 %s code (flat envelope) as a conflict carrying the code",
    async (code) => {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(409, { code, message: "x" })));
      vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
      expect(await markFulfillmentShipped("fulfillment-1", {}, "key-4d")).toEqual({
        outcome: "conflict",
        message: "x",
        code,
      });
    },
  );

  it("markFulfillmentShipped reads the code from the nested error envelope too", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(409, { error: { code: "ORDER_NOT_OPEN", message: "m" } })),
    );
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    const result = await markFulfillmentShipped("fulfillment-1", {}, "key-4e");
    expect(result).toMatchObject({ outcome: "conflict", code: "ORDER_NOT_OPEN" });
  });

  it("markFulfillmentShipped maps an old API's 404 (route missing) to not_found, never ok", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(404, { code: "NOT_FOUND" })));
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    expect(await markFulfillmentShipped("fulfillment-1", {}, "key-4f")).toEqual({
      outcome: "not_found",
    });
  });

  it("recordFulfillmentWebhook posts carrier/eventId/kind to /fulfillments/:id/webhook", async () => {
    const fetchMock = stubOk();
    await recordFulfillmentWebhook(
      "fulfillment-1",
      { carrier: "dhl", eventId: "evt-1", kind: "confirmed" },
      "key-5",
    );
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/fulfillments/fulfillment-1/webhook");
    expect(JSON.parse(init.body as string)).toEqual({
      carrier: "dhl",
      eventId: "evt-1",
      kind: "confirmed",
    });
  });

  it("maps a 403 to forbidden", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(403, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await advanceFulfillment("fulfillment-1", "cancelled", "key-6");
    expect(result).toEqual({ outcome: "forbidden" });
  });
});
