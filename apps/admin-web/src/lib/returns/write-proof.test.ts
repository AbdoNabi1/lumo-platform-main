import { beforeEach, describe, expect, it } from "vitest";
import type { ReturnListDto } from "./list-dto";
import {
  ITEM_1,
  ITEM_2,
  LINE_A,
  LINE_B,
  ORDER_ID,
  OTHER_ORDER_ID,
  OTHER_RETURN_ID,
  RETURN_ID,
  returnItemJson,
  returnJson,
  returnListJson,
  WAREHOUSE_ID,
  CONTRADICTORY_LISTS,
} from "./test-fixtures";
import {
  acceptAnswer,
  createAnswer,
  createdReturnMatches,
  inspectionAnswer,
  markReceivedAnswer,
  rejectAnswer,
  statusAnswer,
} from "./write-proof";

beforeEach(() => {
  expect.hasAssertions();
});

const LATER = [
  "items_accepted",
  "refund_requested",
  "replacement_requested",
  "repair_requested",
  "closed",
];

describe("createAnswer", () => {
  const ok = { returnId: RETURN_ID, status: "requested", replay: false };

  it("accepts a fresh create only as `requested`", () => {
    expect(createAnswer(ok)).toBe(true);
    expect(createAnswer({ ...ok, status: "approved" })).toBe(false);
  });

  it("accepts a replay in any lifecycle status", () => {
    for (const status of ["requested", "approved", "items_accepted", "closed"]) {
      expect(createAnswer({ ...ok, status, replay: true })).toBe(true);
    }
    expect(createAnswer({ ...ok, status: "lost", replay: true })).toBe(false);
  });

  it.each([
    ["no return id", { status: "requested", replay: false }],
    ["a return id that is not an id", { ...ok, returnId: "1" }],
    ["no replay flag", { returnId: RETURN_ID, status: "requested" }],
    ["an empty body", {}],
    ["nothing", null],
  ])("refuses %s", (_name, body) => {
    expect(createAnswer(body)).toBe(false);
  });
});

describe("createdReturnMatches (the id is proven by the refreshed list)", () => {
  const lines = [
    { orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged" },
    { orderItemRef: LINE_B, quantity: 1, reasonCode: "other", reasonNote: "torn" },
  ];
  const list = (overrides: Record<string, unknown> = {}): ReturnListDto =>
    returnListJson({
      items: [
        returnJson({
          items: [
            returnItemJson({
              orderItemRef: LINE_B,
              quantity: 1,
              reasonCode: "other",
              reasonNote: "torn",
            }),
            returnItemJson(),
          ],
        }),
      ],
      ...overrides,
    }) as unknown as ReturnListDto;

  it("matches the same lines in any order, ignoring the id's letter case", () => {
    const upper = lines.map((l) => ({ ...l, orderItemRef: l.orderItemRef.toUpperCase() }));
    expect(createdReturnMatches(list(), ORDER_ID, RETURN_ID, upper)).toBe(true);
  });

  it.each([
    ["another return id", list(), ORDER_ID, OTHER_RETURN_ID, lines],
    ["another order's list", list(), OTHER_ORDER_ID, RETURN_ID, lines],
    ["a missing line", list(), ORDER_ID, RETURN_ID, lines.slice(0, 1)],
    [
      "an extra line",
      list(),
      ORDER_ID,
      RETURN_ID,
      [...lines, { ...lines[0]!, orderItemRef: ITEM_1 }],
    ],
    ["another quantity", list(), ORDER_ID, RETURN_ID, [{ ...lines[0]!, quantity: 1 }, lines[1]!]],
    [
      "another reason",
      list(),
      ORDER_ID,
      RETURN_ID,
      [{ ...lines[0]!, reasonCode: "late" }, lines[1]!],
    ],
    ["another note", list(), ORDER_ID, RETURN_ID, [lines[0]!, { ...lines[1]!, reasonNote: "wet" }]],
    ["the same line twice", list(), ORDER_ID, RETURN_ID, [lines[0]!, lines[0]!]],
  ])("does not match %s", (_name, read, orderId, returnId, wanted) => {
    expect(createdReturnMatches(read, orderId, returnId, wanted)).toBe(false);
  });
});

describe("statusAnswer (decision, RMA, close, resolution)", () => {
  const check = statusAnswer(RETURN_ID, "approved");

  it("needs the submitted return and the expected status", () => {
    expect(check({ returnId: RETURN_ID, status: "approved" })).toBe(true);
    expect(check({ returnId: RETURN_ID.toUpperCase(), status: "approved" })).toBe(true);
    expect(check({ returnId: OTHER_RETURN_ID, status: "approved" })).toBe(false);
    expect(check({ returnId: RETURN_ID, status: "rejected" })).toBe(false);
    expect(check({ status: "approved" })).toBe(false);
    expect(check({})).toBe(false);
  });
});

describe("markReceivedAnswer", () => {
  const check = markReceivedAnswer(RETURN_ID);
  const ok = { returnId: RETURN_ID, status: "package_received", duplicate: false, version: 4 };

  it("accepts a fresh or re-attested receipt, and a duplicate in any later status", () => {
    expect(check(ok)).toBe(true);
    expect(check({ ...ok, status: "inspection_completed" })).toBe(true);
    expect(check({ ...ok, status: "closed", duplicate: true })).toBe(true);
  });

  it.each([
    ["a fresh receipt in a closed return", { ...ok, status: "closed" }],
    ["a status before receipt", { ...ok, status: "rma_generated", duplicate: true }],
    ["another return", { ...ok, returnId: OTHER_RETURN_ID }],
    ["no duplicate flag", { ...ok, duplicate: undefined }],
    ["no version", { ...ok, version: undefined }],
  ])("refuses %s", (_name, body) => {
    expect(check(body)).toBe(false);
  });
});

describe("inspectionAnswer", () => {
  const check = inspectionAnswer(RETURN_ID);
  const ok = {
    returnId: RETURN_ID,
    status: "package_received",
    changed: true,
    completed: false,
    version: 4,
  };

  it("accepts a recorded line, the completing line, and an unchanged replay later", () => {
    expect(check(ok)).toBe(true);
    expect(check({ ...ok, status: "inspection_completed", completed: true })).toBe(true);
    expect(check({ ...ok, status: "closed", changed: false })).toBe(true);
  });

  it.each([
    ["completed but still receiving", { ...ok, completed: true }],
    [
      "completed without a change",
      { ...ok, status: "inspection_completed", changed: false, completed: true },
    ],
    ["a change to a closed return", { ...ok, status: "closed" }],
    ["another return", { ...ok, returnId: OTHER_RETURN_ID }],
    ["no changed flag", { ...ok, changed: undefined }],
    ["no version", { ...ok, version: -1 }],
  ])("refuses %s", (_name, body) => {
    expect(check(body)).toBe(false);
  });
});

describe("rejectAnswer", () => {
  const check = rejectAnswer(RETURN_ID);

  it("accepts items_rejected, or closed for a replay, with a version", () => {
    expect(check({ returnId: RETURN_ID, status: "items_rejected", version: 5 })).toBe(true);
    expect(check({ returnId: RETURN_ID, status: "closed", version: 6 })).toBe(true);
    expect(check({ returnId: RETURN_ID, status: "items_accepted", version: 5 })).toBe(false);
    expect(check({ returnId: RETURN_ID, status: "items_rejected" })).toBe(false);
    expect(check({ returnId: OTHER_RETURN_ID, status: "items_rejected", version: 5 })).toBe(false);
  });
});

describe("acceptAnswer", () => {
  const submitted = [
    { orderItemRef: LINE_A, disposition: "restock", itemId: ITEM_1, quantity: 2 },
    { orderItemRef: LINE_B, disposition: "discard", itemId: null, quantity: 1 },
  ] as const;
  const restocked = {
    orderItemRef: LINE_A,
    disposition: "restock",
    requestedQuantity: 2,
    appliedQuantity: 2,
    shortfall: 0,
    outcome: "restocked",
    itemId: ITEM_1,
    warehouseId: WAREHOUSE_ID,
  };
  const discarded = {
    orderItemRef: LINE_B,
    disposition: "discard",
    requestedQuantity: 1,
    appliedQuantity: 0,
    shortfall: 0,
    outcome: "no_stock_effect",
    itemId: null,
    warehouseId: null,
  };
  const answer = (overrides: Record<string, unknown> = {}) => ({
    returnId: RETURN_ID,
    status: "items_accepted",
    version: 7,
    replay: false,
    lines: [discarded, restocked],
    ...overrides,
  });
  const check = acceptAnswer(RETURN_ID, submitted);
  const withFirst = (line: Record<string, unknown>) =>
    answer({ lines: [{ ...restocked, ...line }, discarded] });

  it("accepts the exact line set in any order", () => {
    expect(check(answer())).toBe(true);
  });

  it("accepts a fresh answer only as items_accepted and a replay in any later status", () => {
    for (const status of LATER.slice(1)) {
      expect(check(answer({ status }))).toBe(false);
    }
    for (const status of LATER) {
      expect(check(answer({ status, replay: true }))).toBe(true);
    }
    expect(check(answer({ status: "inspection_completed", replay: true }))).toBe(false);
  });

  it("accepts a capped restock with its shortfall and a missing recorded deduction", () => {
    expect(check(withFirst({ outcome: "capped", appliedQuantity: 1, shortfall: 1 }))).toBe(true);
    expect(check(withFirst({ outcome: "capped", appliedQuantity: 0, shortfall: 2 }))).toBe(true);
    const unchosen = [{ ...submitted[0], itemId: null }, submitted[1]];
    expect(
      acceptAnswer(
        RETURN_ID,
        unchosen,
      )(
        withFirst({
          outcome: "no_recorded_deduction",
          appliedQuantity: 0,
          shortfall: 2,
          itemId: null,
          warehouseId: null,
        }),
      ),
    ).toBe(true);
  });

  it.each([
    ["another return", answer({ returnId: OTHER_RETURN_ID })],
    ["no replay flag", answer({ replay: undefined })],
    ["no version", answer({ version: undefined })],
    ["no lines", answer({ lines: undefined })],
    ["a missing line", answer({ lines: [restocked] })],
    [
      "an extra line",
      answer({ lines: [restocked, discarded, { ...discarded, orderItemRef: ITEM_2 }] }),
    ],
    ["a duplicated line instead of the other", answer({ lines: [restocked, restocked] })],
    [
      "another disposition",
      withFirst({
        disposition: "refurbish",
        outcome: "no_stock_effect",
        appliedQuantity: 0,
        itemId: null,
        warehouseId: null,
      }),
    ],
    ["another requested quantity", withFirst({ requestedQuantity: 3, appliedQuantity: 3 })],
    ["more applied than asked", withFirst({ appliedQuantity: 3 })],
    ["a wrong shortfall", withFirst({ shortfall: 1 })],
    ["restocked but not all", withFirst({ appliedQuantity: 1, shortfall: 1 })],
    ["capped yet complete", withFirst({ outcome: "capped" })],
    ["no deduction yet applied", withFirst({ outcome: "no_recorded_deduction" })],
    [
      "a restock with no stock effect",
      withFirst({ outcome: "no_stock_effect", appliedQuantity: 0, shortfall: 2 }),
    ],
    ["another stock row than the chosen one", withFirst({ itemId: ITEM_2 })],
    ["applied units with no row", withFirst({ itemId: null, warehouseId: null })],
    ["a row without its warehouse", withFirst({ warehouseId: null })],
    ["a row id that is not an id", withFirst({ warehouseId: "main" })],
    [
      "a discard that moved stock",
      answer({ lines: [restocked, { ...discarded, appliedQuantity: 1 }] }),
    ],
    [
      "a discard with a row",
      answer({ lines: [restocked, { ...discarded, itemId: ITEM_1, warehouseId: WAREHOUSE_ID }] }),
    ],
    ["an empty body", {}],
  ])("refuses %s", (_name, body) => {
    expect(check(body)).toBe(false);
  });
});

describe("createdReturnMatches: a contradictory list proves no create", () => {
  const wanted = [{ orderItemRef: LINE_A, quantity: 2, reasonCode: "damaged" }];

  it.each(CONTRADICTORY_LISTS)("not with %s", (_name, overrides) => {
    const list = returnListJson(overrides) as unknown as ReturnListDto;
    expect(createdReturnMatches(list, ORDER_ID, RETURN_ID, wanted)).toBe(false);
  });

  it("does under a historical spelling of the order", () => {
    const orderId = "abcdef00-0000-4000-8000-00000000000a";
    const list = returnListJson({
      orderRef: orderId,
      items: [returnJson({ orderRef: ` ${orderId.toUpperCase()} ` })],
    }) as unknown as ReturnListDto;
    expect(createdReturnMatches(list, orderId, RETURN_ID, wanted)).toBe(true);
  });
});
