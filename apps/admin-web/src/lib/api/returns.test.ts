import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ITEM_1,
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

const {
  fetchReturnByOrder,
  createReturn,
  decideReturn,
  generateReturnRma,
  receiveReturnPackage,
  recordReturnInspection,
  acceptReturnItems,
  advanceReturn,
  resolveReturn,
  fetchReturnsByOrder,
} = await import("./returns");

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

/**
 * T5.3's 8 return write functions. None of their handlers map the response through a DTO (see
 * `returns.ts`'s own doc comment above `isUnknown`), so every one of these asserts the request
 * shape only (path, method, body, idempotency header) plus the ok/error mapping — same discipline
 * `orders.test.ts`'s T5.2 write-function tests use for the 5 non-DTO order writes.
 */
describe("T5.3 write functions", () => {
  function stubOk(body: unknown = {}): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
    return fetchMock;
  }

  function requestOf(fetchMock: ReturnType<typeof vi.fn>): [string, RequestInit] {
    return fetchMock.mock.calls[0] as [string, RequestInit];
  }

  it("createReturn posts to /returns with orderRef and items", async () => {
    const fetchMock = stubOk();
    const input = {
      orderRef: "order-1",
      items: [
        {
          orderItemRef: "item-1",
          productRef: "product-1",
          quantity: 2,
          reasonCode: "damaged",
          reasonNote: "Box was crushed",
        },
      ],
    };
    const result = await createReturn(input, "key-1");

    expect(result.outcome).toBe("ok");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual(input);
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
  });

  it("decideReturn posts approved and an optional note to /returns/:returnId/decision", async () => {
    const fetchMock = stubOk();
    await decideReturn("return-1", true, "Looks legitimate", "key-2");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/decision");
    expect(JSON.parse(init.body as string)).toEqual({
      approved: true,
      note: "Looks legitimate",
    });
  });

  it("decideReturn omits note from the body when not given", async () => {
    const fetchMock = stubOk();
    await decideReturn("return-1", false, undefined, "key-2b");
    const [, init] = requestOf(fetchMock);
    expect(JSON.parse(init.body as string)).toEqual({ approved: false });
  });

  it("generateReturnRma posts rmaNumber to /returns/:returnId/rma", async () => {
    const fetchMock = stubOk();
    await generateReturnRma("return-1", "RMA-123", "key-3");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/rma");
    expect(JSON.parse(init.body as string)).toEqual({ rmaNumber: "RMA-123" });
  });

  it("receiveReturnPackage posts source and callbackId to /returns/:returnId/receive with the idempotency header even though the route itself is not idempotent", async () => {
    const fetchMock = stubOk();
    await receiveReturnPackage("return-1", "warehouse-1", "callback-1", "key-4");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/receive");
    expect(JSON.parse(init.body as string)).toEqual({
      source: "warehouse-1",
      callbackId: "callback-1",
    });
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-4");
  });

  it("recordReturnInspection posts itemRef, passed, and an optional note to /returns/:returnId/inspection", async () => {
    const fetchMock = stubOk();
    await recordReturnInspection("return-1", "item-1", true, "Undamaged", "key-5");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/inspection");
    expect(JSON.parse(init.body as string)).toEqual({
      itemRef: "item-1",
      passed: true,
      note: "Undamaged",
    });
  });

  it("acceptReturnItems posts the items array to /returns/:returnId/accept", async () => {
    const fetchMock = stubOk();
    const items = [{ orderItemRef: "item-1", disposition: "restock" }];
    await acceptReturnItems("return-1", items, "key-6");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/accept");
    expect(JSON.parse(init.body as string)).toEqual({ items });
  });

  it("advanceReturn posts toStatus to /returns/:returnId/transitions", async () => {
    const fetchMock = stubOk();
    await advanceReturn("return-1", "closed", "key-7");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/transitions");
    expect(JSON.parse(init.body as string)).toEqual({ toStatus: "closed" });
  });

  it("resolveReturn posts outcome plus optional amountMinor/currency to /returns/:returnId/resolution", async () => {
    const fetchMock = stubOk();
    await resolveReturn("return-1", "refund", 1999, "USD", "key-8");
    const [url, init] = requestOf(fetchMock);
    expect(url).toBe("http://runtime.test/api/v1/returns/return-1/resolution");
    expect(JSON.parse(init.body as string)).toEqual({
      outcome: "refund",
      amountMinor: 1999,
      currency: "USD",
    });
  });

  it("resolveReturn omits amountMinor/currency from the body when not given", async () => {
    const fetchMock = stubOk();
    await resolveReturn("return-1", "replacement", undefined, undefined, "key-9");
    const [, init] = requestOf(fetchMock);
    expect(JSON.parse(init.body as string)).toEqual({ outcome: "replacement" });
  });

  it("maps a 403 to forbidden for a permission-gated write", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(403, {}));
    vi.stubGlobal("fetch", fetchMock);
    const result = await advanceReturn("return-1", "closed", "key-10");
    expect(result).toEqual({ outcome: "forbidden" });
  });

  it("maps a 409 to conflict (e.g. an invalid transition for the current status)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(409, { message: "Invalid transition" }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await advanceReturn("return-1", "closed", "key-11");
    expect(result).toEqual({ outcome: "conflict", message: "Invalid transition" });
  });

  it("maps a 422 to invalid, preserving the fields", async () => {
    const envelope = {
      message: "Invalid input",
      fields: [{ field: "rmaNumber", message: "must not be empty" }],
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(422, envelope));
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateReturnRma("return-1", "", "key-12");
    expect(result).toEqual({
      outcome: "invalid",
      message: "Invalid input",
      fields: [{ field: "rmaNumber", message: "must not be empty" }],
    });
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
      unreadable: [{ returnId: RETURN_ID, orderRef: ORDER_ID }],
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
