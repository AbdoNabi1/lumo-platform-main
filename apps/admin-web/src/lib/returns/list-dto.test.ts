import { beforeEach, describe, expect, it } from "vitest";
import { isReturnListDto } from "./list-dto";
import {
  ITEM_1,
  ITEM_2,
  LINE_A,
  LINE_B,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
} from "./test-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

type Json = Record<string, unknown>;

const candidate = (overrides: Json = {}): Json => ({
  itemId: ITEM_1,
  warehouseId: WAREHOUSE_ID,
  warehouseName: null,
  remaining: 1,
  ...overrides,
});

const previewLine = (overrides: Json = {}): Json => ({
  orderItemRef: LINE_A,
  requestedQuantity: 2,
  candidates: [candidate()],
  poolState: "eligible",
  shipmentPending: false,
  manualReturnRestock: { state: "unavailable" },
  ...overrides,
});

const lineB = returnItemJson({ orderItemRef: LINE_B, quantity: 1 });
const previewB = previewLine({ orderItemRef: LINE_B, requestedQuantity: 1 });

/** An inspected return of two lines (A: 2 units, B: 1), in that persisted order. */
const inspected = (acceptPreview: unknown): Json =>
  returnListJson({
    items: [
      returnJson({
        status: "inspection_completed",
        items: [returnItemJson(), lineB],
        acceptPreview,
      }),
    ],
  });

const onlyA = (line: Json): Json => ({ lines: [line, previewB] });

describe("the accept preview (the server's own rules, against the return's lines)", () => {
  it.each([
    ["unavailable", { unavailable: true }],
    ["a full preview", { lines: [previewLine(), previewB] }],
    [
      "every pool state with its flags, a known advisory and a case-different ref",
      {
        lines: [
          previewLine({
            orderItemRef: LINE_A.toUpperCase(),
            candidates: [candidate({ warehouseName: "Cairo" }), candidate({ itemId: ITEM_2 })],
            manualReturnRestock: {
              state: "known",
              quantity: 0,
              scope: "variant_since_first_shipment",
            },
          }),
          { ...previewB, poolState: "pending", shipmentPending: true, candidates: [] },
        ],
      },
    ],
    [
      "exhausted and absent without rows",
      onlyA(previewLine({ poolState: "absent", candidates: [] })),
    ],
  ])("reads %s", (_name, preview) => {
    expect(isReturnListDto(inspected(preview))).toBe(true);
  });

  it.each([
    ["both alternatives", { unavailable: true, lines: null }],
    ["both alternatives, with lines", { unavailable: true, lines: [previewLine(), previewB] }],
    ["unavailable: false", { unavailable: false, lines: [previewLine(), previewB] }],
    ["neither alternative", {}],
    [
      "an eligible, pending pool with no row",
      onlyA(previewLine({ shipmentPending: true, candidates: [] })),
    ],
    ["an eligible pool with no row", onlyA(previewLine({ candidates: [] }))],
    ["a pending flag on a pool that is not pending", onlyA(previewLine({ shipmentPending: true }))],
    ["a pending pool without the flag", onlyA(previewLine({ poolState: "pending" }))],
    ["a missing line", { lines: [previewLine()] }],
    ["an extra line", { lines: [previewLine(), previewB, previewB] }],
    ["a foreign line", onlyA(previewLine({ orderItemRef: ITEM_2 }))],
    ["lines out of persisted order", { lines: [previewB, previewLine()] }],
    ["another quantity", onlyA(previewLine({ requestedQuantity: 1 }))],
    ["one row twice", onlyA(previewLine({ candidates: [candidate(), candidate()] }))],
    ["a row that is not an id", onlyA(previewLine({ candidates: [candidate({ itemId: "x" })] }))],
    [
      "a warehouse that is not an id",
      onlyA(previewLine({ candidates: [candidate({ warehouseId: "x" })] })),
    ],
    ["an empty row", onlyA(previewLine({ candidates: [candidate({ remaining: 0 })] }))],
    ["an unknown pool state", onlyA(previewLine({ poolState: "open" }))],
    [
      "an advisory of another scope",
      onlyA(
        previewLine({ manualReturnRestock: { state: "known", quantity: 1, scope: "variant" } }),
      ),
    ],
  ])("refuses %s", (_name, preview) => {
    expect(isReturnListDto(inspected(preview))).toBe(false);
  });
});

describe("blocked reasons", () => {
  const blocked = (orderItemRef: unknown): Json =>
    returnListJson({
      blocked: {
        code: "RETURN_REVIEW_REQUIRED",
        reasons: [{ code: "OVERCOMMITTED", returnId: RETURN_ID, orderItemRef }],
      },
    });

  it("type-checks the optional line ref", () => {
    expect(isReturnListDto(blocked(undefined))).toBe(true);
    expect(isReturnListDto(blocked(LINE_A))).toBe(true);
    expect(isReturnListDto(blocked(7))).toBe(false);
    expect(isReturnListDto(blocked(null))).toBe(false);
  });
});

/** Stored history the server really publishes: none of it may turn the whole read into an error. */
describe("historical rows stay readable", () => {
  it.each([0, 1.5, -1, 2])("with a stored quantity of %s and no preview", (quantity) => {
    const list = returnListJson({
      items: [
        returnJson({
          status: "inspection_completed",
          items: [returnItemJson({ quantity })],
          acceptPreview: { unavailable: true },
        }),
      ],
    });
    expect(isReturnListDto(list)).toBe(true);
  });

  it("with legacy receipt, legacy and review inspections and null evidence", () => {
    const evidence = { passed: null, note: null, confirmedQuantity: null, actorId: null, at: null };
    const list = returnListJson({
      items: [
        returnJson({
          status: "closed",
          createdAt: null,
          inspectionReview: true,
          receipt: {
            kind: "legacy_staff_receipt",
            actorId: "staff-1",
            receivedAt: "2025-01-01T00:00:00.000Z",
            note: null,
          },
          receiptEvidence: "missing",
          items: [
            returnItemJson({ inspection: { state: "review", ...evidence } }),
            returnItemJson({
              orderItemRef: LINE_B,
              inspection: { state: "legacy", ...evidence, passed: true },
            }),
          ],
        }),
      ],
    });
    expect(isReturnListDto(list)).toBe(true);
  });

  it.each([
    ["a label", { actorLabel: "Omar" }, true],
    ["no label", {}, true],
    ["a label that is not text", { actorLabel: 5 }, false],
    ["a null label", { actorLabel: null }, false],
  ])("with %s beside each actor", (_n, label, ok) => {
    const at = "2025-01-01T00:00:00.000Z";
    const who = { actorId: "staff-1", ...label };
    const inspection = { state: "full", passed: true, note: null, confirmedQuantity: 2, at };
    for (const fields of [
      { receipt: { kind: "manual", receivedAt: at, note: null, ...who } },
      { rejection: { decidedAt: at, note: null, ...who } },
      { acceptDecision: { decidedAt: at, ...who } },
      { items: [returnItemJson({ inspection: { ...inspection, ...who } })] },
    ]) {
      expect(isReturnListDto(returnListJson({ items: [returnJson(fields)] }))).toBe(ok);
    }
  });
});

describe("what became of a decided refund", () => {
  const listed = (refund: Json): Json =>
    returnListJson({ items: [returnJson({ status: "refund_requested", ...refund })] });

  it("is optional (an older API), and every state is read with or without a payment", () => {
    expect(isReturnListDto(listed({}))).toBe(true);
    for (const refundSettlement of ["completed", "unconfirmed", "refused", "not_started"]) {
      for (const refundPaymentIntentId of [null, "intent-1"]) {
        expect(isReturnListDto(listed({ refundSettlement, refundPaymentIntentId }))).toBe(true);
      }
    }
  });

  it.each([
    { refundSettlement: "paid" },
    { refundSettlement: null },
    { refundSettlement: "completed", refundPaymentIntentId: "" },
    { refundSettlement: "completed", refundPaymentIntentId: 1 },
  ])("refuses %j rather than guess", (refund) => {
    expect(isReturnListDto(listed(refund))).toBe(false);
  });
});
