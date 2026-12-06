import { beforeEach, describe, expect, it } from "vitest";
import {
  draftKey,
  EMPTY_STOCK_DRAFTS,
  inFlightBatch,
  isFrozen,
  previewOf,
  reduceStockDrafts,
  requestFor,
  type StockDraftInput,
  type StockDraftState,
} from "./stock-draft-reducer";

beforeEach(() => {
  expect.hasAssertions();
});

const cell: StockDraftInput = {
  productId: "p1",
  variantId: "v1",
  warehouseId: "w1",
  mode: "available",
  value: 7,
  reason: "correction",
  note: "",
  label: "Linen Tee · Blue / M · Main shop",
};
const key = draftKey(cell);
const otherCell: StockDraftInput = { ...cell, variantId: "v2", mode: "delta", value: -2 };

function upsert(state: StockDraftState, draft: StockDraftInput, newOpKey: string): StockDraftState {
  return reduceStockDrafts(state, { type: "upsert", draft, newOpKey });
}

const BLOCKED = "Still unresolved — retry";

describe("stock draft reducer", () => {
  it("caps a save at 100 and keeps the remaining draft explicitly not attempted", () => {
    let state = EMPTY_STOCK_DRAFTS;
    for (let i = 0; i < 101; i++) {
      state = upsert(state, { ...cell, variantId: String(i) }, `key-${i}`);
    }
    state = reduceStockDrafts(state, { type: "beginSave" });
    expect(inFlightBatch(state)).toHaveLength(100);
    expect(state.entries.get(draftKey({ ...cell, variantId: "100" }))).toMatchObject({
      attempt: "notAttempted",
      opKey: "key-100",
      frozen: null,
    });
    const first = inFlightBatch(state);
    state = reduceStockDrafts(state, {
      type: "applyTopRefusal",
      message: "Forbidden",
      blockedMessage: BLOCKED,
    });
    expect(state.entries.get(draftKey({ ...cell, variantId: "100" }))?.attempt).toBe(
      "notAttempted",
    );
    expect(first).toHaveLength(100);
  });
  it("a second edit of the same cell in either column replaces the single entry", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = upsert(state, { ...cell, mode: "onHand", value: 9 }, "k2");
    expect(state.entries.size).toBe(1);
    expect(state.entries.get(key)).toMatchObject({ mode: "onHand", value: 9, opKey: "k2" });
    state = upsert(state, { ...cell, mode: "delta", value: -1 }, "k3");
    expect(state.entries.size).toBe(1);
    expect(state.entries.get(key)).toMatchObject({ mode: "delta", value: -1 });
    // another variant or another location is another entry
    state = upsert(state, otherCell, "k4");
    state = upsert(state, { ...cell, warehouseId: "w2" }, "k5");
    expect(state.entries.size).toBe(3);
  });

  it("previews: available 5 on reserved 3 → onHand 8; onHand 5 → available 2; delta -2 on onHand 10 → 8", () => {
    expect(previewOf({ mode: "available", value: 5 }, { onHand: 10, reserved: 3 })).toEqual({
      onHand: 8,
      available: 5,
    });
    expect(previewOf({ mode: "onHand", value: 5 }, { onHand: 10, reserved: 3 })).toEqual({
      onHand: 5,
      available: 2,
    });
    expect(previewOf({ mode: "delta", value: -2 }, { onHand: 10, reserved: 3 })).toEqual({
      onHand: 8,
      available: 5,
    });
    // pure: the server numbers are never changed
    const current = { onHand: 10, reserved: 3 };
    previewOf({ mode: "delta", value: 4 }, current);
    expect(current).toEqual({ onHand: 10, reserved: 3 });
  });

  it("requestFor posts exactly one quantity field, the variant, the reason and a trimmed non-blank note", () => {
    const entry = (over: Partial<StockDraftInput>) =>
      upsert(EMPTY_STOCK_DRAFTS, { ...cell, ...over }, "k").entries.get(key)!;
    expect(requestFor(entry({}))).toEqual({
      endpoint: "adjust",
      body: {
        productId: "p1",
        variantId: "v1",
        warehouseId: "w1",
        reason: "correction",
        available: 7,
      },
    });
    expect(requestFor(entry({ mode: "onHand", value: 0, note: "  shelf count  " }))).toEqual({
      endpoint: "adjust",
      body: {
        productId: "p1",
        variantId: "v1",
        warehouseId: "w1",
        reason: "correction",
        note: "shelf count",
        onHand: 0,
      },
    });
    const delta = requestFor(entry({ mode: "delta", value: -2, reason: "damaged" }));
    expect(delta.body).toMatchObject({ delta: -2, reason: "damaged" });
    expect(delta.body).not.toHaveProperty("available");
    expect(delta.body).not.toHaveProperty("note");
    expect(JSON.stringify(delta)).not.toContain("mode");
  });

  it("opKey is re-minted only when the previous attempt is never or refused", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    // in flight: frozen, an edit is ignored
    expect(upsert(state, { ...cell, value: 99 }, "k2")).toBe(state);
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "unknown", message: "lost" }],
      blockedMessage: BLOCKED,
    });
    expect(state.entries.get(key)).toMatchObject({ attempt: "unknown", opKey: "k1" });
    expect(upsert(state, { ...cell, value: 99 }, "k2")).toBe(state);

    // refused → editable with a new key
    let refused = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    refused = reduceStockDrafts(refused, { type: "beginSave" });
    refused = reduceStockDrafts(refused, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "refused", message: "below committed", rolledBack: true }],
      blockedMessage: BLOCKED,
    });
    expect(refused.entries.get(key)).toMatchObject({ attempt: "refused", frozen: null });
    const edited = upsert(refused, { ...cell, value: 8 }, "k2");
    expect(edited.entries.get(key)).toMatchObject({
      opKey: "k2",
      attempt: "never",
      error: null,
      value: 8,
    });
  });

  it("a saved result removes only the matching opKey", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = upsert(state, otherCell, "k2");
    state = reduceStockDrafts(state, { type: "beginSave" });
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "saved", available: 7 }],
      blockedMessage: BLOCKED,
    });
    expect([...state.entries.keys()]).toEqual([draftKey(otherCell)]);
    expect(state.savedNotice).toEqual({ count: 1 });
    expect(state.saving).toBe(false);
  });

  it("a late result with an older opKey never removes a newer entry", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    // the first attempt is resolved as refused, the user edits again (k2), then a LATE saved for k1 arrives
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "refused", message: "no", rolledBack: true }],
      blockedMessage: BLOCKED,
    });
    state = upsert(state, { ...cell, value: 11 }, "k2");
    const late = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "saved", available: 7 }],
      blockedMessage: BLOCKED,
    });
    expect(late.entries.get(key)).toMatchObject({ opKey: "k2", value: 11, attempt: "never" });
  });

  it("frozen (inFlight/unknown) entries cannot be edited or discarded", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = upsert(state, otherCell, "k2");
    state = reduceStockDrafts(state, { type: "beginSave" });
    expect(isFrozen(state.entries.get(key)!)).toBe(true);
    expect(reduceStockDrafts(state, { type: "discard" }).entries.size).toBe(2);
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [
        { opKey: "k1", outcome: "unknown", message: "lost" },
        { opKey: "k2", outcome: "refused", message: "no", rolledBack: true },
      ],
      blockedMessage: BLOCKED,
    });
    const discarded = reduceStockDrafts(state, { type: "discard" });
    expect([...discarded.entries.keys()]).toEqual([key]);
    expect(discarded.entries.get(key)?.attempt).toBe("unknown");
    // never-attempted drafts are discardable
    expect(
      reduceStockDrafts(upsert(EMPTY_STOCK_DRAFTS, cell, "k9"), { type: "discard" }).entries.size,
    ).toBe(0);
  });

  it("remove drops one never-sent or refused draft and never a frozen one", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = upsert(state, otherCell, "k2");
    state = reduceStockDrafts(state, { type: "remove", key });
    expect([...state.entries.keys()]).toEqual([draftKey(otherCell)]);
    expect(reduceStockDrafts(state, { type: "remove", key })).toBe(state);
    state = reduceStockDrafts(state, { type: "beginSave" });
    expect(reduceStockDrafts(state, { type: "remove", key: draftKey(otherCell) })).toBe(state);
  });

  it("failed/unknown entries keep reason, note and error", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, { ...cell, reason: "damaged", note: "cracked" }, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "unknown", message: "Couldn't confirm" }],
      blockedMessage: BLOCKED,
    });
    expect(state.entries.get(key)).toMatchObject({
      reason: "damaged",
      note: "cracked",
      error: "Couldn't confirm",
      attempt: "unknown",
      ambiguous: true,
    });
    expect(state.savedNotice).toBeNull();
  });

  it("a retry resends the frozen request and key, even after the draft's mode changed on screen", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    const firstBatch = inFlightBatch(state);
    state = reduceStockDrafts(state, { type: "applyLostResponse", message: "lost" });
    state = reduceStockDrafts(state, { type: "beginSave" });
    expect(inFlightBatch(state)).toEqual(firstBatch);
    expect(firstBatch).toEqual([{ opKey: "k1", request: requestFor(state.entries.get(key)!) }]);
  });

  it("double submit is blocked while saving", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    expect(state.saving).toBe(true);
    expect(reduceStockDrafts(state, { type: "beginSave" })).toBe(state);
    expect(reduceStockDrafts(EMPTY_STOCK_DRAFTS, { type: "beginSave" })).toBe(EMPTY_STOCK_DRAFTS);
  });

  it("an edit clears the Saved notice", () => {
    let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
    state = reduceStockDrafts(state, { type: "beginSave" });
    state = reduceStockDrafts(state, {
      type: "applyResults",
      results: [{ opKey: "k1", outcome: "saved", available: 7 }],
      blockedMessage: BLOCKED,
    });
    expect(state.savedNotice).toEqual({ count: 1 });
    expect(upsert(state, cell, "k2").savedNotice).toBeNull();
  });

  describe("preserved uncertainty (R12-B)", () => {
    function unresolved(): StockDraftState {
      let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
      state = reduceStockDrafts(state, { type: "beginSave" });
      return reduceStockDrafts(state, {
        type: "applyResults",
        results: [{ opKey: "k1", outcome: "unknown", message: "lost" }],
        blockedMessage: BLOCKED,
      });
    }

    it("a transport refusal (401/403/422) of an already-unknown key stays unknown, frozen, with the blocked message", () => {
      let state = reduceStockDrafts(unresolved(), { type: "beginSave" });
      const frozenBefore = state.entries.get(key)?.frozen;
      state = reduceStockDrafts(state, {
        type: "applyResults",
        results: [{ opKey: "k1", outcome: "refused", message: "Signed out", rolledBack: false }],
        blockedMessage: BLOCKED,
      });
      expect(state.entries.get(key)).toMatchObject({
        attempt: "unknown",
        error: BLOCKED,
        opKey: "k1",
        ambiguous: true,
      });
      expect(state.entries.get(key)?.frozen).toEqual(frozenBefore);
      expect(upsert(state, { ...cell, value: 1 }, "k2")).toBe(state);
    });

    it("a top-level refusal (forbidden/invalid, no API call) keeps an unresolved key unknown but refuses a never-sent one", () => {
      let state = reduceStockDrafts(unresolved(), {
        type: "upsert",
        draft: otherCell,
        newOpKey: "k2",
      });
      state = reduceStockDrafts(state, { type: "beginSave" });
      state = reduceStockDrafts(state, {
        type: "applyTopRefusal",
        message: "You can't change stock",
        blockedMessage: BLOCKED,
      });
      expect(state.entries.get(key)).toMatchObject({
        attempt: "unknown",
        error: BLOCKED,
        opKey: "k1",
      });
      expect(state.entries.get(draftKey(otherCell))).toMatchObject({
        attempt: "refused",
        error: "You can't change stock",
        frozen: null,
      });
      expect(state.saving).toBe(false);
    });

    it("a rolled-back refusal (target gone, below Committed) resolves an unresolved key", () => {
      let state = reduceStockDrafts(unresolved(), { type: "beginSave" });
      state = reduceStockDrafts(state, {
        type: "applyResults",
        results: [
          { opKey: "k1", outcome: "refused", message: "Below committed", rolledBack: true },
        ],
        blockedMessage: BLOCKED,
      });
      expect(state.entries.get(key)).toMatchObject({
        attempt: "refused",
        ambiguous: false,
        frozen: null,
      });
    });

    it("a valid replay/success resolves it and removes the draft", () => {
      let state = reduceStockDrafts(unresolved(), { type: "beginSave" });
      state = reduceStockDrafts(state, {
        type: "applyResults",
        results: [{ opKey: "k1", outcome: "saved", available: 7 }],
        blockedMessage: BLOCKED,
      });
      expect(state.entries.size).toBe(0);
    });

    it("a lost response (the action call itself failed) makes whatever was in flight unknown", () => {
      let state = upsert(EMPTY_STOCK_DRAFTS, cell, "k1");
      state = reduceStockDrafts(state, { type: "beginSave" });
      state = reduceStockDrafts(state, { type: "applyLostResponse", message: "lost" });
      expect(state.entries.get(key)).toMatchObject({
        attempt: "unknown",
        ambiguous: true,
        error: "lost",
      });
      expect(state.saving).toBe(false);
    });
  });

  it("owns the history drawer so it survives a refresh", () => {
    let state = reduceStockDrafts(EMPTY_STOCK_DRAFTS, {
      type: "openDrawer",
      productId: "p1",
      variantId: "v1",
    });
    expect(state.activeDrawer).toEqual({ productId: "p1", variantId: "v1" });
    state = reduceStockDrafts(state, { type: "closeDrawer" });
    expect(state.activeDrawer).toBeNull();
  });
});
