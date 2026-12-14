import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Wave 3b-1a (R4, R7): the money-record fields are optional in both directions. A new web reading an
// old API must see "today's behaviour"; a 503 money-fact failure must stay the existing safe error.
const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: jwtVerifyMock,
}));

const { fetchOrdersPage, fetchOrder } = await import("./orders");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const PAGE_INFO = { hasNextPage: false, endCursor: null };

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    orderNumber: "1001",
    customerRef: "customer-1",
    status: "paid",
    currency: "EGP",
    totalMinor: 10000,
    createdAt: "2026-10-09T10:00:00.000Z",
    customerName: null,
    itemCount: 1,
    shippingMethod: null,
    paymentStatus: "paid",
    fulfillmentStatus: "unfulfilled",
    ...overrides,
  };
}

function stubFetch(response: Response) {
  const fetchMock = vi.fn().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  expect.hasAssertions();
  cookiesMock.mockResolvedValue({ get: () => undefined });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("fetchOrdersPage payment filter (R7)", () => {
  it("sends ?paymentStatus=partially_refunded when asked, and nothing otherwise", async () => {
    expect.hasAssertions();
    const fetchMock = stubFetch(jsonResponse(200, { items: [], pageInfo: PAGE_INFO }));
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { items: [], pageInfo: PAGE_INFO })),
    );

    await fetchOrdersPage({ view: "open", paymentStatus: "partially_refunded" });
    await fetchOrdersPage({ view: "open" });

    const first = new URL(String(fetchMock.mock.calls[0]?.[0]));
    const second = new URL(String(fetchMock.mock.calls[1]?.[0]));
    expect(first.searchParams.get("paymentStatus")).toBe("partially_refunded");
    expect(first.searchParams.get("view")).toBe("open");
    expect(second.searchParams.has("paymentStatus")).toBe(false);
  });

  it("forwards supportsPaymentStatusFilter: true from a new API", async () => {
    expect.hasAssertions();
    stubFetch(
      jsonResponse(200, {
        items: [item({ paymentStatus: "partially_refunded" })],
        pageInfo: PAGE_INFO,
        supportsPaymentStatusFilter: true,
      }),
    );

    const result = await fetchOrdersPage({ paymentStatus: "partially_refunded" });

    expect(result).toMatchObject({ outcome: "ok", supportsPaymentStatusFilter: true });
    expect(result.outcome === "ok" && result.items[0]?.paymentStatus).toBe("partially_refunded");
  });

  it("an old API (no marker) stays an ordinary success with the marker ABSENT, never defaulted to true", async () => {
    expect.hasAssertions();
    stubFetch(jsonResponse(200, { items: [item()], pageInfo: PAGE_INFO }));

    const result = await fetchOrdersPage({ paymentStatus: "partially_refunded" });

    expect(result.outcome).toBe("ok");
    expect(result).not.toHaveProperty("supportsPaymentStatusFilter");
  });

  it("an explicit false is forwarded as false", async () => {
    expect.hasAssertions();
    stubFetch(
      jsonResponse(200, { items: [], pageInfo: PAGE_INFO, supportsPaymentStatusFilter: false }),
    );

    expect(await fetchOrdersPage({})).toMatchObject({
      outcome: "ok",
      supportsPaymentStatusFilter: false,
    });
  });

  it.each([["yes"], [1], [null], [{}], [[]]])(
    "a marker that is not a boolean (%j) is an unexpected response, never 'supported'",
    async (marker) => {
      expect.hasAssertions();
      stubFetch(
        jsonResponse(200, { items: [], pageInfo: PAGE_INFO, supportsPaymentStatusFilter: marker }),
      );

      const result = await fetchOrdersPage({ paymentStatus: "partially_refunded" });

      expect(result).toEqual({
        outcome: "error",
        message: "Admin API returned an unexpected response shape",
      });
    },
  );

  it("a 503 (money facts unavailable) is the ordinary error outcome, with no guessed rows", async () => {
    expect.hasAssertions();
    stubFetch(
      jsonResponse(503, {
        code: "REFUND_FACTS_UNAVAILABLE",
        message: "Order payment details are temporarily unavailable.",
      }),
    );

    const result = await fetchOrdersPage({ paymentStatus: "partially_refunded" });

    expect(result).toEqual({ outcome: "error", message: "Admin API responded with status 503" });
    expect(result).not.toHaveProperty("items");
  });
});

describe("fetchOrder money record (R4, old/new compatibility)", () => {
  const detail = (overrides: Record<string, unknown> = {}) => ({
    id: "00000000-0000-4000-8000-000000000001",
    orderNumber: "1001",
    customerRef: "customer-1",
    status: "paid",
    currency: "EGP",
    totalMinor: 10000,
    createdAt: "2026-10-09T10:00:00.000Z",
    items: [],
    paymentStatus: "paid",
    fulfillmentStatus: "unfulfilled",
    paymentProvider: "stripe",
    refundable: true,
    ...overrides,
  });

  it("an old detail response (none of the new fields) is accepted as is", async () => {
    expect.hasAssertions();
    stubFetch(jsonResponse(200, detail()));

    const result = await fetchOrder("00000000-0000-4000-8000-000000000001");

    expect(result.outcome).toBe("ok");
    const order = result.outcome === "ok" ? result.order : null;
    expect(order?.refundable).toBe(true);
    expect(order?.canRefund).toBeUndefined();
    expect(order?.refunds).toBeUndefined();
    expect(order?.refundedMinor).toBeUndefined();
    expect(order?.refundableBalanceMinor).toBeUndefined();
  });

  it("a new detail response passes the record through untouched", async () => {
    expect.hasAssertions();
    const refunds = [
      {
        id: "00000000-0000-4000-8000-000000000002",
        amountMinor: 2500,
        currency: "EGP",
        source: "order_route",
        refundedAt: "2026-10-10T10:00:00.000Z",
      },
    ];
    stubFetch(
      jsonResponse(
        200,
        detail({
          paymentStatus: "partially_refunded",
          refundedMinor: 2500,
          refundableBalanceMinor: 7500,
          canRefund: true,
          refunds,
        }),
      ),
    );

    const result = await fetchOrder("00000000-0000-4000-8000-000000000001");

    expect(result.outcome === "ok" && result.order).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedMinor: 2500,
      refundableBalanceMinor: 7500,
      canRefund: true,
      refunds,
    });
  });

  it("a 503 on the order is the ordinary error outcome: no order, no guessed status", async () => {
    expect.hasAssertions();
    stubFetch(
      jsonResponse(503, {
        code: "REFUND_FACTS_UNAVAILABLE",
        message: "Order payment details are temporarily unavailable.",
      }),
    );

    const result = await fetchOrder("00000000-0000-4000-8000-000000000001");

    expect(result).toEqual({ outcome: "error", message: "Admin API responded with status 503" });
    expect(result).not.toHaveProperty("order");
  });
});

describe("partial-fulfilment capability (wave 3b-1b-2): absence means unsupported", () => {
  it("an old list response carries NO supportsPartialFulfillment, never defaulted to false or true", async () => {
    stubFetch(jsonResponse(200, { items: [item()], pageInfo: PAGE_INFO }));
    const result = await fetchOrdersPage({});
    expect(result).toMatchObject({ outcome: "ok" });
    expect(result).not.toHaveProperty("supportsPartialFulfillment");
  });

  it.each([true, false])(
    "forwards an explicit supportsPartialFulfillment: %s from the new API",
    async (flag) => {
      stubFetch(
        jsonResponse(200, {
          items: [item()],
          pageInfo: PAGE_INFO,
          supportsPartialFulfillment: flag,
        }),
      );
      expect(await fetchOrdersPage({})).toMatchObject({
        outcome: "ok",
        supportsPartialFulfillment: flag,
      });
    },
  );

  it.each(["yes", 1, null])(
    "a malformed capability marker (%j) is an unexpected response, never 'supported'",
    async (marker) => {
      stubFetch(
        jsonResponse(200, { items: [], pageInfo: PAGE_INFO, supportsPartialFulfillment: marker }),
      );
      expect((await fetchOrdersPage({})).outcome).toBe("error");
    },
  );

  it("an old order detail has neither field and passes through untouched", async () => {
    stubFetch(jsonResponse(200, { id: "o-1", items: [] }));
    const result = await fetchOrder("o-1");
    expect(result).toMatchObject({ outcome: "ok" });
    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.order.supportsPartialFulfillment).toBeUndefined();
    expect(result.order.fulfillment).toBeUndefined();
  });

  it("a new order detail carries the capability and the server's facts through untouched", async () => {
    const facts = {
      status: "partially_fulfilled",
      exact: true,
      totals: { orderedUnits: 5 },
      lines: [],
      warnings: [],
      canCreate: { allowed: true, reason: null },
      canUseWholeOrderCarrier: {
        allowed: false,
        reason: "CARRIER_PARTIAL_UNSUPPORTED",
        targetFulfillmentId: null,
      },
    };
    stubFetch(
      jsonResponse(200, {
        id: "o-1",
        items: [],
        supportsPartialFulfillment: true,
        fulfillment: facts,
      }),
    );
    const result = await fetchOrder("o-1");
    if (result.outcome !== "ok") throw new Error("expected ok");
    expect(result.order.supportsPartialFulfillment).toBe(true);
    expect(result.order.fulfillment).toEqual(facts);
  });

  it.each([
    { supportsPartialFulfillment: "true" },
    { fulfillment: "nope" },
    { fulfillment: { totals: {} } },
  ])("a malformed capability or facts block (%j) is an unexpected response", async (extra) => {
    stubFetch(jsonResponse(200, { id: "o-1", items: [], ...extra }));
    expect((await fetchOrder("o-1")).outcome).toBe("error");
  });
});
