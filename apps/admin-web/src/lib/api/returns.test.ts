import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ITEM_1,
  CONTRADICTORY_LISTS,
  LINE_A,
  ORDER_ID,
  OTHER_ORDER_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "@/lib/returns/test-fixtures";

const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: jwtVerifyMock,
}));

const { fetchReturnByOrder, fetchReturnsByOrder } = await import("./returns");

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

const returnDetail = {
  id: "return-1",
  orderRef: "order-1",
  status: "requested",
  items: [
    {
      orderItemRef: "item-1",
      productRef: "product-1",
      quantity: 1,
      reasonCode: "damaged",
      reasonNote: null,
      disposition: null,
    },
  ],
  rmaNumber: null,
  approved: null,
  approvalNote: null,
  refundOutcome: null,
  refundAmountMinor: null,
  refundCurrency: null,
};

describe("fetchReturnByOrder", () => {
  it("returns the ok outcome with the return request for a successful response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, returnDetail));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchReturnByOrder("order-1");
    expect(result).toEqual({ outcome: "ok", returnRequest: returnDetail });
  });

  it("maps a 404 to not_found (no return opened for this order)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(404, { code: "NOT_FOUND" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchReturnByOrder("order-1");
    expect(result).toEqual({ outcome: "not_found" });
  });

  it("maps a 401 to unauthorized", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(401, {}));
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchReturnByOrder("order-1");
    expect(result).toEqual({ outcome: "unauthorized" });
  });

  it("sends the orderId url-encoded", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, returnDetail));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");

    await fetchReturnByOrder("order with spaces");

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe("http://runtime.test/api/v1/orders/order%20with%20spaces/return");
  });
});

describe("fetchReturnsByOrder (the strict, versioned plural read)", () => {
  function answer(status: number, body: unknown): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  it("reads GET /orders/:id/returns and returns the whole list as sent", async () => {
    expect.hasAssertions();
    const body = returnListJson();
    const fetchMock = answer(200, body);

    expect(await fetchReturnsByOrder(ORDER_ID)).toEqual({ outcome: "ok", list: body });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://runtime.test/api/v1/orders/${ORDER_ID}/returns`,
    );
  });

  it("accepts every optional fact a later status carries", async () => {
    expect.hasAssertions();
    const preview = {
      lines: [
        {
          orderItemRef: LINE_A,
          requestedQuantity: 2,
          candidates: [
            { itemId: ITEM_1, warehouseId: WAREHOUSE_ID, warehouseName: null, remaining: 1 },
          ],
          poolState: "eligible",
          shipmentPending: false,
          manualReturnRestock: {
            state: "known",
            quantity: 0,
            scope: "variant_since_first_shipment",
          },
        },
      ],
    };
    const body = returnListJson({
      items: [
        returnJson({
          status: "inspection_completed",
          acceptPreview: preview,
          receipt: {
            kind: "manual",
            actorId: "staff-1",
            receivedAt: "2026-12-02T10:00:00.000Z",
            note: null,
          },
          receiptEvidence: "recorded",
          items: [
            returnItemJson({
              inspection: {
                state: "full",
                passed: true,
                note: null,
                confirmedQuantity: 2,
                actorId: "staff-1",
                at: "2026-12-02T11:00:00.000Z",
              },
            }),
          ],
        }),
        returnJson({
          id: "00000000-0000-4000-8000-000000000003",
          status: "closed",
          acceptDecision: { actorId: "staff-1", decidedAt: "2026-12-03T10:00:00.000Z" },
          refundOutcome: "refund",
          refundAmountMinor: 500,
          refundCurrency: "EGP",
          rejection: null,
          items: [
            returnItemJson({
              disposition: "restock",
              outcome: {
                requestedQuantity: 2,
                appliedQuantity: 1,
                shortfall: 1,
                outcome: "capped",
                itemId: ITEM_1,
                warehouseId: WAREHOUSE_ID,
              },
            }),
          ],
        }),
      ],
      blocked: {
        code: "RETURN_REVIEW_REQUIRED",
        reasons: [{ code: "OVERCOMMITTED", returnId: RETURN_ID, orderItemRef: LINE_A }],
      },
      unreadable: [{ returnId: "00000000-0000-4000-8000-000000000004", orderRef: "junk" }],
      createRefusal: "RETURN_ORDER_NOT_SHIPPED",
    });
    answer(200, body);

    expect(await fetchReturnsByOrder(ORDER_ID)).toEqual({ outcome: "ok", list: body });
  });

  it.each([
    ["another UI version", returnListJson({ returnsUiVersion: "w3b1b4" })],
    ["no UI version", returnListJson({ returnsUiVersion: undefined })],
    ["no returnable", returnListJson({ returnable: undefined })],
    ["no items", returnListJson({ items: undefined })],
    ["no unreadable", returnListJson({ unreadable: undefined })],
    ["no blocked field", returnListJson({ blocked: undefined })],
    ["an unknown createRefusal", returnListJson({ createRefusal: "OTHER" })],
    ["a return without version", returnListJson({ items: [returnJson({ version: undefined })] })],
    ["an unknown status", returnListJson({ items: [returnJson({ status: "lost" })] })],
    [
      "a line without quantity",
      returnListJson({ items: [returnJson({ items: [returnItemJson({ quantity: "2" })] })] }),
    ],
    [
      "a line without the outcome field",
      returnListJson({ items: [returnJson({ items: [returnItemJson({ outcome: undefined })] })] }),
    ],
    [
      "an unknown inspection state",
      returnListJson({
        items: [
          returnJson({
            items: [
              returnItemJson({
                inspection: {
                  state: "maybe",
                  passed: null,
                  note: null,
                  confirmedQuantity: null,
                  actorId: null,
                  at: null,
                },
              }),
            ],
          }),
        ],
      }),
    ],
    [
      "an inspected return without its preview",
      returnListJson({
        items: [returnJson({ status: "inspection_completed", acceptPreview: undefined })],
      }),
    ],
    [
      "a malformed preview line",
      returnListJson({
        items: [returnJson({ status: "inspection_completed", acceptPreview: { lines: [{}] } })],
      }),
    ],
    [
      "a returnable line without available",
      returnListJson({ returnable: [{ orderItemRef: LINE_A }] }),
    ],
    ["another order's list", returnListJson({ orderRef: OTHER_ORDER_ID })],
    ["an empty object", {}],
  ])("answers error, never an empty list, for %s", async (_name, body) => {
    expect.hasAssertions();
    answer(200, body);
    expect(await fetchReturnsByOrder(ORDER_ID)).toMatchObject({ outcome: "error" });
  });

  it("answers error for a 2xx that is not JSON", async () => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>", { status: 200 })));
    expect(await fetchReturnsByOrder(ORDER_ID)).toMatchObject({ outcome: "error" });
  });

  it("answers legacy for a 404 (the caller has already read the order, so the route is what is missing)", async () => {
    expect.hasAssertions();
    answer(404, { message: "Route not found" });
    expect(await fetchReturnsByOrder(ORDER_ID)).toEqual({ outcome: "legacy" });
  });

  it.each([401, 403])("answers unauthorized for %i", async (status) => {
    expect.hasAssertions();
    answer(status, {});
    expect(await fetchReturnsByOrder(ORDER_ID)).toEqual({ outcome: "unauthorized" });
  });

  it("answers error for a server failure", async () => {
    expect.hasAssertions();
    answer(500, {});
    expect(await fetchReturnsByOrder(ORDER_ID)).toMatchObject({ outcome: "error" });
  });
});

describe("proven writes (wave 3b-1b-3): success is only what the server proved", () => {
  const api = () => import("./returns");
  const OTHER = "00000000-0000-4000-8000-000000000003";
  const lines = [
    { orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1, quantity: 1 },
  ] as const;
  const acceptBody = {
    returnId: RETURN_ID,
    status: "items_accepted",
    version: 4,
    replay: false,
    lines: [
      {
        orderItemRef: LINE_A,
        disposition: "restock",
        requestedQuantity: 1,
        appliedQuantity: 1,
        shortfall: 0,
        outcome: "restocked",
        itemId: ITEM_1,
        warehouseId: WAREHOUSE_ID,
      },
    ],
  };

  type Writes = Awaited<ReturnType<typeof api>>;
  /** name, run, the exact path, the exact body, a proven 2xx. */
  const WRITES = [
    [
      "create",
      (w: Writes) =>
        w.submitCreateReturn(
          { orderRef: ORDER_ID, items: [{ orderItemRef: LINE_A, quantity: 1, reasonCode: "d" }] },
          "key-1",
        ),
      "/returns",
      { orderRef: ORDER_ID, items: [{ orderItemRef: LINE_A, quantity: 1, reasonCode: "d" }] },
      { returnId: RETURN_ID, status: "requested", replay: false },
    ],
    [
      "decision",
      (w: Writes) => w.submitDecision(RETURN_ID, { approved: false, note: "no" }, "key-1"),
      `/returns/${RETURN_ID}/decision`,
      { approved: false, note: "no" },
      { returnId: RETURN_ID, status: "rejected" },
    ],
    [
      "rma",
      (w: Writes) => w.submitRma(RETURN_ID, "R-1", "key-1"),
      `/returns/${RETURN_ID}/rma`,
      { rmaNumber: "R-1" },
      { returnId: RETURN_ID, status: "rma_generated" },
    ],
    [
      "mark-received",
      (w: Writes) => w.submitMarkReceived(RETURN_ID, { expectedVersion: 3 }, "key-1"),
      `/returns/${RETURN_ID}/mark-received`,
      { expectedVersion: 3 },
      { returnId: RETURN_ID, status: "package_received", duplicate: false, version: 4 },
    ],
    [
      "inspection",
      (w: Writes) =>
        w.submitInspection(
          RETURN_ID,
          { itemRef: LINE_A, passed: true, confirmedQuantity: 1, expectedVersion: 3 },
          "key-1",
        ),
      `/returns/${RETURN_ID}/inspection`,
      { itemRef: LINE_A, passed: true, confirmedQuantity: 1, expectedVersion: 3 },
      {
        returnId: RETURN_ID,
        status: "package_received",
        changed: true,
        completed: false,
        version: 4,
      },
    ],
    [
      "reject-items",
      (w: Writes) => w.submitRejectItems(RETURN_ID, { note: "n", expectedVersion: 3 }, "key-1"),
      `/returns/${RETURN_ID}/reject-items`,
      { note: "n", expectedVersion: 3 },
      { returnId: RETURN_ID, status: "items_rejected", version: 4 },
    ],
    [
      "accept-decision",
      (w: Writes) => w.submitAcceptDecision(RETURN_ID, { lines, expectedVersion: 3 }, "key-1"),
      `/returns/${RETURN_ID}/accept-decision`,
      {
        items: [{ orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1 }],
        expectedVersion: 3,
      },
      acceptBody,
    ],
    [
      "close",
      (w: Writes) => w.submitClose(RETURN_ID, "key-1"),
      `/returns/${RETURN_ID}/transitions`,
      { toStatus: "closed" },
      { returnId: RETURN_ID, status: "closed" },
    ],
    [
      "resolution",
      (w: Writes) =>
        w.submitResolution(
          RETURN_ID,
          { outcome: "refund", amountMinor: 500, currency: "EGP" },
          "key-1",
        ),
      `/returns/${RETURN_ID}/resolution`,
      { outcome: "refund", amountMinor: 500, currency: "EGP" },
      { returnId: RETURN_ID, status: "refund_requested" },
    ],
    [
      "finish-refund",
      (w: Writes) => w.finishReturnRefund(RETURN_ID, undefined, "key-1"),
      `/returns/${RETURN_ID}/refund/finish`,
      {},
      { returnId: RETURN_ID, state: "completed", amountMinor: 500, currency: "EGP" },
    ],
    [
      "finish-refund after an unproven failure",
      (w: Writes) => w.finishReturnRefund(RETURN_ID, "not on the dashboard", "key-1"),
      `/returns/${RETURN_ID}/refund/finish`,
      { previousNotPaid: true, note: "not on the dashboard" },
      {
        returnId: RETURN_ID,
        state: "unconfirmed",
        refundId: "refund-1",
        amountMinor: 500,
        currency: "EGP",
      },
    ],
    [
      "close-without-refund",
      (w: Writes) => w.submitCloseWithoutRefund(RETURN_ID, "cash given", "key-1"),
      `/returns/${RETURN_ID}/transitions`,
      { toStatus: "closed", withoutRefund: true, note: "cash given" },
      { returnId: RETURN_ID, status: "closed" },
    ],
  ] as const;

  function answer(status: number, body: unknown): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(status, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  describe.each(WRITES)("%s", (_name, run, path, body, proof) => {
    it("sends the exact body with the given key and returns the proven answer", async () => {
      expect.hasAssertions();
      const fetchMock = answer(200, proof);

      expect(await run(await api())).toEqual({ outcome: "ok", data: proof });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`http://runtime.test/api/v1${path}`);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual(body);
      expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
    });

    it("is unknown for an unproven or wrong-target 2xx, a server failure and a lost reply", async () => {
      expect.hasAssertions();
      const writes = await api();
      for (const unproven of [{}, { ...proof, returnId: _name === "create" ? "x" : OTHER }]) {
        answer(200, unproven);
        expect(await run(writes)).toEqual({ outcome: "unknown" });
      }
      answer(500, { code: "UNEXPECTED" });
      expect(await run(writes)).toEqual({ outcome: "unknown" });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("socket hang up")));
      expect(await run(writes)).toEqual({ outcome: "unknown" });
    });

    it("keeps a refusal a refusal, with its code and details", async () => {
      expect.hasAssertions();
      const writes = await api();
      answer(409, { code: "RETURN_STALE", message: "m", details: { currentVersion: 9 } });
      expect(await run(writes)).toEqual({
        outcome: "conflict",
        message: "m",
        code: "RETURN_STALE",
        details: { currentVersion: 9 },
      });
      answer(403, {});
      expect(await run(writes)).toEqual({ outcome: "forbidden" });
      answer(404, {});
      expect(await run(writes)).toEqual({ outcome: "not_found" });
    });

    it("is unknown while the same key is still in flight (the first request may yet apply)", async () => {
      expect.hasAssertions();
      answer(409, {
        code: "CONFLICT",
        message: "A request with this Idempotency-Key is already in flight",
      });
      expect(await run(await api())).toEqual({ outcome: "unknown" });
    });
  });
});

describe("fetchReturnsByOrder: unambiguous membership", () => {
  const ORDER = "abcdef00-0000-4000-8000-00000000000a";

  function serveList(body: unknown): void {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, body)));
  }

  it.each(CONTRADICTORY_LISTS)("is an error, never a list, for %s", async (_name, overrides) => {
    expect.hasAssertions();
    serveList(returnListJson(overrides));
    expect(await fetchReturnsByOrder(ORDER_ID)).toMatchObject({ outcome: "error" });
  });

  it("keeps a historical spelling of the order and a separate unreadable row", async () => {
    expect.hasAssertions();
    const body = returnListJson({
      orderRef: ORDER,
      items: [returnJson({ orderRef: `  ${ORDER.toUpperCase()} ` })],
      unreadable: [{ returnId: "not-a-uuid", orderRef: "whatever was stored" }],
    });
    serveList(body);
    expect(await fetchReturnsByOrder(ORDER)).toEqual({ outcome: "ok", list: body });
  });
});

describe("submitCreateReturn: the product is the server's to derive", () => {
  it("sends the lines without any product, even one handed to it", async () => {
    expect.hasAssertions();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(500, {}));
    vi.stubGlobal("fetch", fetchMock);
    const { submitCreateReturn } = await import("./returns");
    const line = { orderItemRef: LINE_A, quantity: 1, reasonCode: "d", reasonNote: "n" };
    const items = [{ ...line, productRef: "someone-elses" }];
    await submitCreateReturn({ orderRef: ORDER_ID, items }, "key-1");
    const init = fetchMock.mock.calls[0]?.[1] as { body: string };
    expect(JSON.parse(init.body)).toEqual({ orderRef: ORDER_ID, items: [line] });
  });
});

describe("a write without a usable key", () => {
  it.each(["", "   ", " key-1", "key-1\n", "k".repeat(201)])(
    "is not sent at all (%j)",
    async (key) => {
      expect.hasAssertions();
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const { submitCreateReturn, submitDecision } = await import("./returns");
      const line = { orderItemRef: LINE_A, quantity: 1, reasonCode: "d" };
      const create = await submitCreateReturn({ orderRef: ORDER_ID, items: [line] }, key);
      const decision = await submitDecision(RETURN_ID, { approved: true }, key);
      for (const result of [create, decision]) expect(result).toMatchObject({ outcome: "invalid" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe("the retired legacy routes", () => {
  it("names neither /accept nor /receive anywhere in the returns client", async () => {
    expect.hasAssertions();
    const { readFileSync } = await import("node:fs");
    // vitest runs from the app's own directory
    const source = readFileSync(`${process.cwd()}/src/lib/api/returns.ts`, "utf8");
    expect(source).not.toMatch(/["'`]\/(accept|receive)["'`]/);
    expect(source).toMatch(/"\/accept-decision"/);
  });
});

describe("writes that may wait for the payment provider", () => {
  const api = () => import("./returns");
  type Writes = Awaited<ReturnType<typeof api>>;

  it.each([
    ["resolution", (w: Writes) => w.submitResolution(RETURN_ID, { outcome: "repair" }, "key-1")],
    ["finish", (w: Writes) => w.finishReturnRefund(RETURN_ID, undefined, "key-1")],
    [
      "close without refund",
      (w: Writes) => w.submitCloseWithoutRefund(RETURN_ID, "cash given", "key-1"),
    ],
    ["close", (w: Writes) => w.submitClose(RETURN_ID, "key-1")],
  ])("%s waits 30 seconds", async (_name, run) => {
    expect.hasAssertions();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, {})));
    const timer = vi.spyOn(globalThis, "setTimeout");
    await run(await api());
    expect(timer).toHaveBeenCalledWith(expect.any(Function), 30_000);
    timer.mockRestore();
  });

  it("a finish answer that says neither paid nor not confirmed is unknown", async () => {
    expect.hasAssertions();
    const base = { returnId: RETURN_ID, amountMinor: 500, currency: "EGP" };
    for (const body of [base, { ...base, state: "sent" }, { ...base, state: "unconfirmed" }]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, body)));
      const writes = await api();
      expect(await writes.finishReturnRefund(RETURN_ID, undefined, "key-1")).toEqual({
        outcome: "unknown",
      });
    }
  });
});
