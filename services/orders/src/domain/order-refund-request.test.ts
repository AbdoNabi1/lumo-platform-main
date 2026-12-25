import { describe, expect, it } from "vitest";
import { id } from "../testing/order-refund-fixture";
import { refundRequest } from "../testing/order-refund-request-fixture";
import {
  assertNewRefundRequest,
  refundRequestMayMove,
  sameRefundRequest,
  type OrderRefundRequest,
} from "./order-refund-request";

const [first, second] = refundRequest(1).lines;
if (first === undefined || second === undefined) throw new Error("fixture has two lines");

describe("assertNewRefundRequest", () => {
  it.each<[string, Partial<OrderRefundRequest>]>([
    ["as staff send it", {}],
    ["an amount alone, for goodwill", { lines: [], shippingMinor: 0, reason: null }],
    [
      "one partly shipped line, once from each side",
      { lines: [first, { ...first, from: "fulfilled" }] },
    ],
    ["a reason of 500 characters", { reason: "x".repeat(500) }],
  ])("takes %s", (_name, over) => {
    expect(() => assertNewRefundRequest(refundRequest(1, over))).not.toThrow();
  });

  it.each<[string, Partial<OrderRefundRequest>]>([
    ["no money", { amountMinor: 0 }],
    ["a fraction of a minor unit", { amountMinor: 1.5 }],
    ["negative shipping", { shippingMinor: -1 }],
    ["an id that is not a uuid", { id: "attempt-1" }],
    ["an order id that is not a uuid", { orderId: "order-1" }],
    ["no key", { refundKey: "" }],
    ["a settled state", { state: "done" }],
    ["a settled time", { settledAt: new Date(0) }],
    ["a currency of two letters", { currency: "EG" }],
    ["an empty reason", { reason: "" }],
    ["a reason of 501 characters", { reason: "x".repeat(501) }],
    ["nobody", { actorId: "  " }],
    ["zero units", { lines: [{ ...first, quantity: 0 }] }],
    ["a negative line amount", { lines: [{ ...first, amountMinor: -1 }] }],
    ["a line that is not a uuid", { lines: [{ ...first, orderItemId: "line-1" }] }],
    ["the same line twice from one side", { lines: [first, { ...first, quantity: 2 }] }],
  ])("refuses %s", (_name, over) => {
    expect(() => assertNewRefundRequest(refundRequest(1, over))).toThrow(
      "Invalid order refund request",
    );
  });
});

describe("sameRefundRequest", () => {
  it("ignores who, when, the state, the line order and the derived amounts", () => {
    const other = refundRequest(1, {
      actorId: "staff-2",
      createdAt: new Date(99),
      state: "void",
      settledAt: new Date(100),
      lines: [{ ...second, amountMinor: 1 }, first],
    });
    expect(sameRefundRequest(refundRequest(1), other)).toBe(true);
  });

  it.each<[string, Partial<OrderRefundRequest>]>([
    ["order", { orderId: id(91) }],
    ["amount", { amountMinor: 1_501 }],
    ["shipping", { shippingMinor: 0 }],
    ["currency", { currency: "USD" }],
    ["reason", { reason: null }],
    ["notify", { notifyCustomer: false }],
    ["quantity", { lines: [{ ...first, quantity: 2 }, second] }],
    ["side", { lines: [{ ...first, from: "fulfilled" }, second] }],
    ["lines", { lines: [first] }],
  ])("sees another %s", (_name, over) => {
    expect(sameRefundRequest(refundRequest(1), refundRequest(1, over))).toBe(false);
  });
});

it("a paid refund wins over void; nothing leaves done", () => {
  expect(refundRequestMayMove("open", "done")).toBe(true);
  expect(refundRequestMayMove("open", "void")).toBe(true);
  expect(refundRequestMayMove("void", "done")).toBe(true);
  expect(refundRequestMayMove("void", "void")).toBe(false);
  expect(refundRequestMayMove("done", "void")).toBe(false);
  expect(refundRequestMayMove("done", "done")).toBe(false);
});

describe("where refunded units go back to", () => {
  const restock = { itemId: id(70), warehouseId: "wh-1", quantity: null };
  const withRestock = (over: object = {}, from: "fulfilled" | "unfulfilled" = "fulfilled") => {
    const [line] = refundRequest(1).lines;
    if (line === undefined) throw new Error("the fixture has lines");
    return refundRequest(1, { lines: [{ ...line, from, restock: { ...restock, ...over } }] });
  };

  it("is accepted on units the customer has", () => {
    expect(() => assertNewRefundRequest(withRestock())).not.toThrow();
  });

  it.each([
    ["an item id that is not a uuid", withRestock({ itemId: "shelf" })],
    ["no warehouse", withRestock({ warehouseId: "" })],
    ["a count before the refund is paid", withRestock({ quantity: 1 })],
    ["units that never shipped", withRestock({}, "unfulfilled")],
  ])("is refused with %s", (_name, request) => {
    expect(() => assertNewRefundRequest(request)).toThrow("Invalid order refund request");
  });

  it("belongs to the attempt: another place, or none, is another refund", () => {
    const [line] = refundRequest(1).lines;
    if (line === undefined) throw new Error("the fixture has lines");
    const none = refundRequest(1, { lines: [{ ...line, from: "fulfilled" }] });
    expect(sameRefundRequest(withRestock(), withRestock({ itemId: id(70).toUpperCase() }))).toBe(
      true,
    );
    expect(sameRefundRequest(withRestock(), withRestock({ itemId: id(71) }))).toBe(false);
    expect(sameRefundRequest(withRestock(), none)).toBe(false);
    // What became of it is not part of what was asked.
    expect(sameRefundRequest(withRestock(), withRestock({ quantity: 2, warehouseId: "x" }))).toBe(
      true,
    );
  });
});
