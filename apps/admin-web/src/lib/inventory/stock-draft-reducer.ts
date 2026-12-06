/**
 * The pure state machine behind the Inventory page's pending changes. Client-safe, no React, no I/O: the
 * provider feeds it user edits and server results and renders what it returns.
 *
 * ONE draft per `${productId}:${variantId}:${warehouseId}` — editing the same cell from either column
 * replaces it. A draft that has been sent is FROZEN together with its request and Idempotency-Key: while
 * `inFlight` or `unknown` it can be neither edited nor discarded, and a retry resends the same key and body.
 * Results are applied by opKey, so a late reply never touches a newer draft of the same cell.
 */
import { DEFAULT_STOCK_REASON, type StockAdjustmentReason } from "./stock-adjustment-reasons";
import { MAX_STOCK_BATCH } from "./stock-batch";
import type {
  FrozenStockRequest,
  StockAttemptState,
  StockBatchEntry,
  StockDraftKey,
  StockDraftMode,
  StockEntryOutcome,
} from "./stock-batch";

export interface StockDraftEntry {
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
  readonly mode: StockDraftMode;
  /** Set to / Adjust by amount; a delta may be negative, the others are ≥ 0. */
  readonly value: number;
  readonly reason: StockAdjustmentReason;
  readonly note: string;
  /** Display only (never sent): "Product · Variant · Location", so an error can say which change it is about. */
  readonly label: string;
  readonly opKey: string;
  readonly attempt: StockAttemptState;
  /** Localized, kept through refreshes, searches, location and page changes. */
  readonly error: string | null;
  /** Set when the entry is first sent; a retry resends exactly this. */
  readonly frozen: FrozenStockRequest | null;
  /** This opKey has had an attempt whose outcome is unresolved (in flight or unknown). */
  readonly ambiguous: boolean;
}

export interface StockDraftState {
  readonly entries: ReadonlyMap<StockDraftKey, StockDraftEntry>;
  /** `role="status"` after a save; cleared on the next edit. */
  readonly savedNotice: { readonly count: number } | null;
  /** Owned here so the drawer survives a table refresh. */
  readonly activeDrawer: { readonly productId: string; readonly variantId: string } | null;
  readonly saving: boolean;
}

export const EMPTY_STOCK_DRAFTS: StockDraftState = {
  entries: new Map(),
  savedNotice: null,
  activeDrawer: null,
  saving: false,
};

export interface StockDraftInput {
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
  readonly mode: StockDraftMode;
  readonly value: number;
  readonly reason: StockAdjustmentReason;
  readonly note: string;
  readonly label: string;
}

export function draftKey(target: {
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
}): StockDraftKey {
  return `${target.productId}:${target.variantId}:${target.warehouseId}`;
}

/** An entry that has been sent and not resolved: it can be neither edited nor discarded. */
export function isFrozen(entry: StockDraftEntry): boolean {
  return entry.attempt === "inFlight" || entry.attempt === "unknown";
}

export interface StockLevelSnapshot {
  readonly onHand: number;
  readonly reserved: number;
}

/**
 * The numbers a pending change would produce, from the server's current numbers (never mutated):
 * Set available → onHand = value + reserved; Set on hand → onHand = value; Adjust by → onHand + value.
 */
export function previewOf(
  entry: Pick<StockDraftEntry, "mode" | "value">,
  current: StockLevelSnapshot,
): { readonly onHand: number; readonly available: number } {
  const onHand =
    entry.mode === "available"
      ? entry.value + current.reserved
      : entry.mode === "onHand"
        ? entry.value
        : current.onHand + entry.value;
  return { onHand, available: onHand - current.reserved };
}

/** What an entry posts: exactly one quantity field, the variant, the reason and a trimmed non-blank note. */
export function requestFor(entry: StockDraftEntry): FrozenStockRequest {
  const note = entry.note.trim();
  const common = {
    productId: entry.productId,
    variantId: entry.variantId,
    warehouseId: entry.warehouseId,
    reason: entry.reason,
    ...(note.length > 0 ? { note } : {}),
  };
  if (entry.mode === "available") {
    return { endpoint: "adjust", body: { ...common, available: entry.value } };
  }
  if (entry.mode === "onHand") {
    return { endpoint: "adjust", body: { ...common, onHand: entry.value } };
  }
  return { endpoint: "adjust", body: { ...common, delta: entry.value } };
}

export type StockDraftAction =
  | { readonly type: "upsert"; readonly draft: StockDraftInput; readonly newOpKey: string }
  | { readonly type: "discard" }
  /** Drops one draft that was never sent or was refused; a sent, unresolved one stays. */
  | { readonly type: "remove"; readonly key: StockDraftKey }
  | { readonly type: "beginSave" }
  | {
      readonly type: "applyResults";
      readonly results: readonly StockEntryOutcome[];
      /** Shown on an unresolved entry whose retry was refused by something that proves nothing. */
      readonly blockedMessage: string;
    }
  | {
      /** The whole call came back refused with NO API call made (not allowed, invalid input). */
      readonly type: "applyTopRefusal";
      readonly message: string;
      readonly blockedMessage: string;
    }
  | {
      /** The call itself failed (network, crash): whatever was in flight may or may not have been applied. */
      readonly type: "applyLostResponse";
      readonly message: string;
    }
  | { readonly type: "openDrawer"; readonly productId: string; readonly variantId: string }
  | { readonly type: "closeDrawer" };

function withEntries(
  state: StockDraftState,
  entries: Map<StockDraftKey, StockDraftEntry>,
  patch: Partial<StockDraftState> = {},
): StockDraftState {
  return { ...state, ...patch, entries };
}

function mapEntries(
  state: StockDraftState,
  change: (entry: StockDraftEntry) => StockDraftEntry | null,
): Map<StockDraftKey, StockDraftEntry> {
  const next = new Map<StockDraftKey, StockDraftEntry>();
  for (const [key, entry] of state.entries) {
    const changed = change(entry);
    if (changed !== null) next.set(key, changed);
  }
  return next;
}

/** Settles an entry that was sent: the central rule of the retry story (R12-B). */
function settle(
  entry: StockDraftEntry,
  result: StockEntryOutcome,
  blockedMessage: string,
): StockDraftEntry | null {
  if (result.outcome === "saved") return null;
  if (result.outcome === "unknown") {
    return { ...entry, attempt: "unknown", error: result.message, ambiguous: true };
  }
  // refused
  if (entry.ambiguous && !result.rolledBack) {
    // A transport-level refusal says nothing about the earlier attempt: keep it frozen and unresolved.
    return { ...entry, attempt: "unknown", error: blockedMessage };
  }
  return { ...entry, attempt: "refused", error: result.message, frozen: null, ambiguous: false };
}

export function reduceStockDrafts(
  state: StockDraftState,
  action: StockDraftAction,
): StockDraftState {
  switch (action.type) {
    case "upsert": {
      const key = draftKey(action.draft);
      const existing = state.entries.get(key);
      if (existing !== undefined && isFrozen(existing)) return state;
      const next = new Map(state.entries);
      next.set(key, {
        ...action.draft,
        // a frozen draft returned above; a never-sent or refused one is resolved, so it gets a fresh key
        opKey: action.newOpKey,
        attempt: "never",
        error: null,
        frozen: null,
        ambiguous: false,
      });
      return withEntries(state, next, { savedNotice: null });
    }
    case "discard": {
      // Only never-attempted and resolved (refused) drafts: a sent, unresolved one stays.
      if (![...state.entries.values()].some((entry) => !isFrozen(entry))) return state;
      return withEntries(
        state,
        mapEntries(state, (entry) => (isFrozen(entry) ? entry : null)),
      );
    }
    case "remove": {
      const existing = state.entries.get(action.key);
      if (existing === undefined || isFrozen(existing)) return state;
      const next = new Map(state.entries);
      next.delete(action.key);
      return withEntries(state, next);
    }
    case "beginSave": {
      if (state.saving || state.entries.size === 0) return state;
      const priority = (entry: StockDraftEntry) =>
        entry.attempt === "unknown" || entry.attempt === "notAttempted"
          ? 0
          : entry.attempt === "refused"
            ? 2
            : 1;
      const selected = new Set(
        [...state.entries.entries()]
          .sort((a, b) => priority(a[1]) - priority(b[1]))
          .slice(0, MAX_STOCK_BATCH)
          .map(([key]) => key),
      );
      return withEntries(
        state,
        mapEntries(state, (entry) => {
          if (!selected.has(draftKey(entry))) {
            return entry.attempt === "never" ? { ...entry, attempt: "notAttempted" } : entry;
          }
          return {
            ...entry,
            attempt: "inFlight",
            error: null,
            frozen: entry.frozen ?? requestFor(entry),
          };
        }),
        { saving: true, savedNotice: null },
      );
    }
    case "applyResults": {
      const byKey = new Map(action.results.map((result) => [result.opKey, result]));
      let saved = 0;
      const next = mapEntries(state, (entry) => {
        const result = byKey.get(entry.opKey);
        if (result === undefined) return entry;
        if (result.outcome === "saved") saved += 1;
        return settle(entry, result, action.blockedMessage);
      });
      return withEntries(state, next, {
        saving: false,
        savedNotice: saved > 0 ? { count: saved } : state.savedNotice,
      });
    }
    case "applyTopRefusal": {
      const next = mapEntries(state, (entry) => {
        if (entry.attempt !== "inFlight") return entry;
        if (entry.ambiguous) {
          return { ...entry, attempt: "unknown", error: action.blockedMessage };
        }
        // never reached the server: a definitive, editable refusal
        return { ...entry, attempt: "refused", error: action.message, frozen: null };
      });
      return withEntries(state, next, { saving: false });
    }
    case "applyLostResponse": {
      const next = mapEntries(state, (entry) =>
        entry.attempt === "inFlight"
          ? { ...entry, attempt: "unknown", error: action.message, ambiguous: true }
          : entry,
      );
      return withEntries(state, next, { saving: false });
    }
    case "openDrawer":
      if (
        state.activeDrawer?.productId === action.productId &&
        state.activeDrawer.variantId === action.variantId
      ) {
        return state;
      }
      return {
        ...state,
        activeDrawer: { productId: action.productId, variantId: action.variantId },
      };
    case "closeDrawer":
      return state.activeDrawer === null ? state : { ...state, activeDrawer: null };
  }
}

/** The batch to send: the frozen request and key of each entry that is in flight. */
export function inFlightBatch(state: StockDraftState): readonly StockBatchEntry[] {
  return [...state.entries.values()]
    .filter((entry) => entry.attempt === "inFlight" && entry.frozen !== null)
    .map((entry) => ({ opKey: entry.opKey, request: entry.frozen as FrozenStockRequest }));
}

export function draftDefaults(): { readonly reason: StockAdjustmentReason; readonly note: string } {
  return { reason: DEFAULT_STOCK_REASON, note: "" };
}
