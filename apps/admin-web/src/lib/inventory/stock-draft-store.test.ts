import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StockDraftInput } from "./stock-draft-reducer";
import {
  createStockDraftStore,
  resetStockDraftStores,
  stockDraftStoreFor,
} from "./stock-draft-store";

beforeEach(() => {
  expect.hasAssertions();
  resetStockDraftStores();
});

const draft: StockDraftInput = {
  productId: "p1",
  variantId: "v1",
  warehouseId: "w1",
  mode: "available",
  value: 4,
  reason: "correction",
  note: "",
  label: "Tee · Main shop",
};

describe("stock draft store", () => {
  it("notifies subscribers on a change, not on a no-op, and stops after unsubscribe", () => {
    const store = createStockDraftStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.dispatch({ type: "upsert", draft, newOpKey: "k1" });
    expect(listener).toHaveBeenCalledTimes(1);
    store.dispatch({ type: "closeDrawer" });
    store.dispatch({ type: "closeDrawer" });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.dispatch({ type: "discard" });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getState().entries.size).toBe(0);
  });

  it("returns the same store for the same session and drops the previous session's", () => {
    const first = stockDraftStoreFor("tenant-a:staff-1");
    first.dispatch({ type: "upsert", draft, newOpKey: "k1" });
    expect(stockDraftStoreFor("tenant-a:staff-1")).toBe(first);
    expect(stockDraftStoreFor("tenant-a:staff-1").getState().entries.size).toBe(1);

    const other = stockDraftStoreFor("tenant-a:staff-2");
    expect(other).not.toBe(first);
    expect(other.getState().entries.size).toBe(0);
    // the first session's drafts are gone for good once another session asks
    expect(stockDraftStoreFor("tenant-a:staff-1").getState().entries.size).toBe(0);
  });
});
