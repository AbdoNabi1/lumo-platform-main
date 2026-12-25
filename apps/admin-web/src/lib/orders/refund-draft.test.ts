import { describe, expect, it } from "vitest";
import type { RefundContextLine } from "./refund-context";
import { refundContext, refundLine, REFUND_LINE_ID } from "./refund-context-fixture";
import {
  draftKey,
  EMPTY_REFUND_DRAFT,
  moneyOf,
  readRefundDraft,
  restockPlaces,
  shelfKey,
  type RefundDraft,
} from "./refund-draft";

const U = draftKey(REFUND_LINE_ID, "unfulfilled");
const F = draftKey(REFUND_LINE_ID, "fulfilled");
const draft = (over: Partial<RefundDraft> = {}): RefundDraft => ({
  ...EMPTY_REFUND_DRAFT,
  ...over,
});

describe("readRefundDraft", () => {
  it("nothing chosen: nothing suggested, and the amount is asked for", () => {
    expect(readRefundDraft(draft(), refundContext())).toMatchObject({
      suggestedMinor: 0,
      errors: { amount: "invalid" },
      intent: null,
    });
  });

  it("units and shipping: the suggestion is their sum, and it is what is sent", () => {
    const read = readRefundDraft(
      draft({ quantities: { [U]: "٢", [F]: "1" }, shipping: "5" }),
      refundContext(),
    );
    expect(read).toMatchObject({ itemsMinor: 3000, shippingMinor: 500, suggestedMinor: 3500 });
    expect(read.errors).toEqual({});
    expect(read.intent).toEqual({
      amountMinor: 3500,
      shippingMinor: 500,
      currency: "EGP",
      lines: [
        { orderItemId: REFUND_LINE_ID, from: "unfulfilled", quantity: 2 },
        { orderItemId: REFUND_LINE_ID, from: "fulfilled", quantity: 1 },
      ],
      reason: "",
      notifyCustomer: true,
    });
  });

  it("a line that does not divide evenly gives back exactly the line, one unit at a time", () => {
    const amounts = [0, 1, 2].map((refunded) => {
      const line = refundLine({
        netMinor: 1000,
        refunded,
        unfulfilled: 3 - refunded,
        fulfilled: 0,
      });
      return readRefundDraft(draft({ quantities: { [U]: "1" } }), refundContext({ lines: [line] }))
        .itemsMinor;
    });
    expect(amounts).toEqual([333, 333, 334]);
  });

  it("never suggests more than is left to refund", () => {
    const read = readRefundDraft(
      draft({ quantities: { [U]: "2" } }),
      refundContext({ refundableMinor: 700 }),
    );
    expect(read.suggestedMinor).toBe(700);
    expect(read.intent?.amountMinor).toBe(700);
  });

  it("a typed amount wins over the suggestion, also with nothing chosen", () => {
    const only = readRefundDraft(draft({ amount: "1.5" }), refundContext());
    expect(only.intent).toMatchObject({ amountMinor: 150, shippingMinor: 0, lines: [] });
    const both = readRefundDraft(
      draft({ amount: "٧٫٢٥", quantities: { [U]: "1" } }),
      refundContext(),
    );
    expect(both).toMatchObject({ suggestedMinor: 1000, intent: { amountMinor: 725 } });
  });

  it.each([
    ["more than the group has", { quantities: { [U]: "3" }, amount: "1" }, { [U]: "over" }],
    ["not a whole number", { quantities: { [F]: "1.5" }, amount: "1" }, { [F]: "invalid" }],
    ["negative", { quantities: { [F]: "-1" }, amount: "1" }, { [F]: "invalid" }],
    ["shipping over", { shipping: "5.01", amount: "1" }, { shipping: "over" }],
    ["shipping not money", { shipping: "five", amount: "1" }, { shipping: "invalid" }],
    ["amount over", { amount: "35.01" }, { amount: "over" }],
    ["amount zero", { amount: "0" }, { amount: "invalid" }],
    ["amount emptied", { amount: "", quantities: { [U]: "1" } }, { amount: "invalid" }],
    ["10,50 is not 1050.00", { amount: "10,50" }, { amount: "invalid" }],
  ])("%s: refused", (_name, over, errors) => {
    const read = readRefundDraft(draft(over), refundContext());
    expect(read.errors).toEqual(errors);
    expect(read.intent).toBeNull();
  });

  it("shipping already refunded is not there to refund again", () => {
    const context = refundContext({ shipping: { paidMinor: 500, refundedMinor: 400 } });
    expect(readRefundDraft(draft({ shipping: "1.01", amount: "1" }), context).errors).toEqual({
      shipping: "over",
    });
    expect(readRefundDraft(draft({ shipping: "1" }), context).intent).toMatchObject({
      shippingMinor: 100,
      amountMinor: 100,
    });
  });

  it("the reason is trimmed and the customer is told unless switched off", () => {
    expect(
      readRefundDraft(draft({ amount: "1", reason: " torn ", notify: false }), refundContext())
        .intent,
    ).toMatchObject({ reason: "torn", notifyCustomer: false });
  });

  describe("units that go back in stock", () => {
    const CAIRO = { itemId: "shelf-1", warehouseName: "Cairo", remaining: 5 };
    const GIZA = { itemId: "shelf-2", warehouseName: null, remaining: 1 };
    const back = (restock: RefundContextLine["restock"]) =>
      refundContext({ lines: [refundLine({ fulfilled: 3, restock })] });
    const sent = (read: ReturnType<typeof readRefundDraft>) =>
      read.intent?.lines.map((line) => line.restockItemId);

    it("one place is used by itself; switched off, nothing goes back", () => {
      const context = back({ state: "ready", candidates: [CAIRO] });
      const quantities = { [U]: "1", [F]: "2" };
      const read = readRefundDraft(draft({ quantities }), context);
      expect(read.restock).toEqual({ offered: true, choose: [] });
      expect(sent(read)).toEqual([undefined, "shelf-1"]);
      expect(restockPlaces(read.intent!.lines, context)).toEqual([
        { warehouseName: "Cairo", quantity: 2 },
      ]);
      const off = readRefundDraft(draft({ quantities, restock: false }), context);
      expect(off.restock.offered).toBe(true);
      expect(sent(off)).toEqual([undefined, undefined]);
      expect(off.intent?.lines[1]).not.toHaveProperty("restockItemId");
      // where units go is not part of what makes two presses the same refund
      expect(moneyOf(read.intent!)).toEqual(moneyOf(off.intent!));
    });

    it("several places: one must be chosen, and one that is gone must be chosen again", () => {
      const context = back({ state: "choose", candidates: [CAIRO, GIZA] });
      const read = (shelf?: string, restock = true) =>
        readRefundDraft(
          draft({
            quantities: { [F]: "2" },
            restock,
            shelves: shelf === undefined ? {} : { [REFUND_LINE_ID]: shelf },
          }),
          context,
        );
      for (const missing of [read(), read("shelf-9")]) {
        expect(missing.errors).toEqual({ [shelfKey(REFUND_LINE_ID)]: "invalid" });
        expect(missing.intent).toBeNull();
        expect(missing.restock.choose).toEqual([REFUND_LINE_ID]);
      }
      expect(read(undefined, false).errors).toEqual({});
      expect(sent(read("shelf-2"))).toEqual(["shelf-2"]);
      // it says what that place can take, not what was asked
      expect(restockPlaces(read("shelf-2").intent!.lines, context)).toEqual([
        { warehouseName: null, quantity: 1 },
      ]);
    });

    it.each(["untracked", "review", "pending"] as const)(
      "%s: the money still goes back, and no stock is asked for",
      (state) => {
        const read = readRefundDraft(
          draft({ quantities: { [F]: "1" } }),
          back({ state, candidates: [] }),
        );
        expect(read.restock).toEqual({ offered: false, choose: [] });
        expect(sent(read)).toEqual([undefined]);
      },
    );

    it("units that never shipped, or a server that says nothing, offer nothing", () => {
      const context = back({ state: "ready", candidates: [CAIRO] });
      expect(readRefundDraft(draft({ quantities: { [U]: "1" } }), context).restock.offered).toBe(
        false,
      );
      const older = readRefundDraft(draft({ quantities: { [F]: "1" } }), back(undefined));
      expect([older.restock.offered, sent(older)]).toEqual([false, [undefined]]);
    });
  });

  it("a quantity typed for a line that is gone is an error, never silently left out", () => {
    const read = readRefundDraft(
      draft({ quantities: { [U]: "1" }, amount: "1" }),
      refundContext({ lines: [] }),
    );
    expect(read.errors).toEqual({ [U]: "over" });
    expect(read.intent).toBeNull();
  });
});
