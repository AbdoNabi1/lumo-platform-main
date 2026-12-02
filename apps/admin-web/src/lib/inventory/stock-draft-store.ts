/**
 * The navigation-persistent owner of the Inventory page's pending changes (R12-B). A module-scoped store
 * keyed by the signed-in session survives everything that unmounts the page — the browser's Back button,
 * a visit to another screen and a return — so a sent-but-unresolved change keeps its frozen request and
 * Idempotency-Key and cannot be lost, re-edited into a new intent or double-applied. It is NOT durable: a
 * full reload or a new session starts empty (no cross-session persistence, no automatic retry loop).
 */
import {
  EMPTY_STOCK_DRAFTS,
  reduceStockDrafts,
  type StockDraftAction,
  type StockDraftState,
} from "./stock-draft-reducer";

export interface StockDraftStore {
  readonly getState: () => StockDraftState;
  readonly dispatch: (action: StockDraftAction) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

export function createStockDraftStore(
  initial: StockDraftState = EMPTY_STOCK_DRAFTS,
): StockDraftStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    getState: () => state,
    dispatch(action) {
      const next = reduceStockDrafts(state, action);
      if (next === state) return;
      state = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const stores = new Map<string, StockDraftStore>();

/**
 * The store of one session. Only the current session's store is kept: asking for a different key drops the
 * others, so a drafts left by a previous staff member never reach the next one in the same tab.
 */
export function stockDraftStoreFor(sessionKey: string): StockDraftStore {
  const existing = stores.get(sessionKey);
  if (existing !== undefined) return existing;
  stores.clear();
  const created = createStockDraftStore();
  stores.set(sessionKey, created);
  return created;
}

/** Test seam: forget every store. */
export function resetStockDraftStores(): void {
  stores.clear();
}
