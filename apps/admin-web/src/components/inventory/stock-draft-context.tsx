"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/ui";
import { saveStockBatchAction } from "@/app/inventory/actions";
import {
  inFlightBatch,
  isFrozen,
  type StockDraftInput,
  type StockDraftState,
} from "@/lib/inventory/stock-draft-reducer";
import { stockDraftStoreFor, type StockDraftStore } from "@/lib/inventory/stock-draft-store";
import type { StockDraftKey } from "@/lib/inventory/stock-batch";
import type { Dictionary } from "@/messages/en";

type Copy = Dictionary["stockAdjust"];

export interface StockDraftApi {
  readonly state: StockDraftState;
  readonly copy: Copy;
  /** Replaces the cell's draft (either column); ignored while that draft is in flight or unresolved. */
  readonly upsert: (draft: StockDraftInput) => void;
  readonly remove: (key: StockDraftKey) => void;
  /** After the real discard dialog: drops never-attempted and refused drafts, never a sent, unresolved one. */
  readonly discard: () => void;
  readonly save: () => Promise<void>;
  readonly openDrawer: (productId: string, variantId: string) => void;
  readonly closeDrawer: () => void;
  /** Drafts a departure would lose (never sent or refused). */
  readonly discardableCount: number;
  /** An app-owned move to another screen: goes through the discard dialog when drafts would be lost. */
  readonly requestNavigate: (href: string) => void;
  /** The bar's Discard: the same real dialog, then the drafts go and the user stays. */
  readonly requestDiscard: () => void;
}

const StockDraftContext = createContext<StockDraftApi | null>(null);

function newOpKey(): string {
  const generator = globalThis.crypto as Crypto | undefined;
  return typeof generator?.randomUUID === "function"
    ? generator.randomUUID()
    : `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** The count of drafts a departure would discard. */
function discardableOf(state: StockDraftState): number {
  let count = 0;
  for (const entry of state.entries.values()) if (!isFrozen(entry)) count += 1;
  return count;
}

/**
 * Mounted by `app/inventory/layout.tsx`, so the pending changes survive search, location and page changes
 * (those stay on `/inventory`). The state itself lives in a module-scoped store keyed by the session, which
 * outlives this component: coming back to the page restores the drafts, their errors and — for a change that
 * was sent and not confirmed — the exact frozen request and Idempotency-Key.
 *
 * Every app-owned departure from `/inventory` (a link click, a programmatic push) opens the real discard
 * Dialog when it would lose a draft; a hard navigation gets the browser's `beforeunload` prompt; the browser
 * Back button cannot be intercepted, which is exactly why the drafts live outside this component.
 */
export function StockDraftProvider({
  sessionKey,
  copy,
  children,
  store: injectedStore,
}: {
  readonly sessionKey: string;
  readonly copy: Copy;
  readonly children: ReactNode;
  /** Test seam: a private store instead of the session's. */
  readonly store?: StockDraftStore;
}) {
  const router = useRouter();
  const store = useMemo(
    () => injectedStore ?? stockDraftStoreFor(sessionKey),
    [injectedStore, sessionKey],
  );
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const discardableCount = discardableOf(state);
  const hasUnsaved = state.entries.size > 0;

  // `href` null: discard in place (the bar's Discard); otherwise the move to confirm.
  const [departure, setDeparture] = useState<{ href: string | null; count: number } | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const upsert = useCallback(
    (draft: StockDraftInput) => store.dispatch({ type: "upsert", draft, newOpKey: newOpKey() }),
    [store],
  );
  const remove = useCallback(
    (key: StockDraftKey) => store.dispatch({ type: "remove", key }),
    [store],
  );
  const discard = useCallback(() => store.dispatch({ type: "discard" }), [store]);
  const openDrawer = useCallback(
    (productId: string, variantId: string) =>
      store.dispatch({ type: "openDrawer", productId, variantId }),
    [store],
  );
  const closeDrawer = useCallback(() => store.dispatch({ type: "closeDrawer" }), [store]);

  const save = useCallback(async () => {
    if (store.getState().saving || store.getState().entries.size === 0) return;
    // A definitive refusal resolved the old attempt; a new Save is a new operation.
    // Unknown entries remain frozen and retain their original key and request.
    for (const entry of store.getState().entries.values()) {
      if (entry.attempt === "refused") {
        store.dispatch({ type: "upsert", draft: entry, newOpKey: newOpKey() });
      }
    }
    store.dispatch({ type: "beginSave" });
    const batch = inFlightBatch(store.getState());
    if (batch.length === 0) {
      store.dispatch({ type: "applyLostResponse", message: copy.server.unknownLost });
      return;
    }
    let result: Awaited<ReturnType<typeof saveStockBatchAction>>;
    try {
      result = await saveStockBatchAction({ entries: batch });
    } catch {
      // The call itself failed: whatever was in flight may or may not have been applied.
      store.dispatch({ type: "applyLostResponse", message: copy.server.unknownLost });
      return;
    }
    if (result.status === "ok") {
      store.dispatch({
        type: "applyResults",
        results: result.results,
        blockedMessage: copy.bar.blockedRetry,
      });
      router.refresh();
    } else {
      store.dispatch({
        type: "applyTopRefusal",
        message: result.message,
        blockedMessage: copy.bar.blockedRetry,
      });
    }
  }, [copy, router, store]);

  const requestNavigate = useCallback(
    (href: string) => {
      if (discardableOf(store.getState()) === 0) {
        router.push(href);
        return;
      }
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setDeparture({ href, count: discardableOf(store.getState()) });
    },
    [router, store],
  );

  const requestDiscard = useCallback(() => {
    const count = discardableOf(store.getState());
    if (count === 0) return;
    returnFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDeparture({ href: null, count });
  }, [store]);

  // A link to another screen: ask first. Same-screen links (pagination, filters) and modified clicks pass.
  useEffect(() => {
    if (discardableCount === 0) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!(target instanceof HTMLAnchorElement)) return;
      if (target.target !== "" && target.target !== "_self") return;
      if (target.hasAttribute("download")) return;
      let destination: URL;
      try {
        destination = new URL(target.href, window.location.href);
      } catch {
        return;
      }
      if (destination.origin !== window.location.origin) return; // a hard navigation: beforeunload
      if (destination.pathname === window.location.pathname) return; // the same screen keeps its drafts
      event.preventDefault();
      event.stopPropagation();
      returnFocusRef.current = target;
      setDeparture({
        href: `${destination.pathname}${destination.search}${destination.hash}`,
        count: discardableCount,
      });
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [discardableCount]);

  // A hard navigation or a closed tab: the browser's own prompt (its text cannot be customised).
  useEffect(() => {
    if (!hasUnsaved) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasUnsaved]);

  const cancelDeparture = () => setDeparture(null);
  const confirmDeparture = () => {
    const href = departure?.href ?? null;
    setDeparture(null);
    // A confirmed move leaves focus where the navigation takes it; an in-place discard keeps the trigger.
    if (href !== null) returnFocusRef.current = null;
    discard();
    if (href !== null) router.push(href);
  };

  const api = useMemo<StockDraftApi>(
    () => ({
      state,
      copy,
      upsert,
      remove,
      discard,
      save,
      openDrawer,
      closeDrawer,
      discardableCount,
      requestNavigate,
      requestDiscard,
    }),
    [
      state,
      copy,
      upsert,
      remove,
      discard,
      save,
      openDrawer,
      closeDrawer,
      discardableCount,
      requestNavigate,
      requestDiscard,
    ],
  );

  const dialog = copy.discardDialog;

  return (
    <StockDraftContext.Provider value={api}>
      {children}
      <Dialog open={departure !== null} onOpenChange={(open) => !open && cancelDeparture()}>
        <DialogContent
          onCloseAutoFocus={(event) => {
            // Cancel and Escape put focus back on what opened this (the link); a confirmed move leaves it be.
            if (returnFocusRef.current !== null) {
              event.preventDefault();
              returnFocusRef.current.focus();
              returnFocusRef.current = null;
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {dialog.title.replace("{count}", String(departure?.count ?? discardableCount))}
            </DialogTitle>
            <DialogDescription>{dialog.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={cancelDeparture}>
              {dialog.keep}
            </Button>
            <Button variant="destructive" onClick={confirmDeparture}>
              {dialog.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </StockDraftContext.Provider>
  );
}

export function useStockDrafts(): StockDraftApi {
  const api = useContext(StockDraftContext);
  if (api === null) throw new Error("useStockDrafts must be used inside <StockDraftProvider>");
  return api;
}

/** Like `useStockDrafts`, but null outside a provider (a table rendered read-only on its own). */
export function useOptionalStockDrafts(): StockDraftApi | null {
  return useContext(StockDraftContext);
}
