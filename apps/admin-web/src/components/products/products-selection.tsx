"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useSearchParams } from "next/navigation";
import { MAX_BULK_PRODUCTS } from "@/lib/products/bulk-status";
import type { Dictionary } from "@/messages/en";

interface SelectionValue {
  /** Selected product ids, in the order they were picked. */
  readonly ids: readonly string[];
  readonly notice: "tooMany" | null;
  readonly toggle: (productId: string, checked: boolean) => void;
  /** Replaces the selection (select all on this page); anything past the cap is refused with the notice. */
  readonly setAll: (productIds: readonly string[]) => void;
  readonly remove: (productIds: readonly string[]) => void;
  readonly clear: () => void;
}

const SelectionContext = createContext<SelectionValue | null>(null);

export function useProductsSelection(): SelectionValue {
  const value = useContext(SelectionContext);
  if (value === null)
    throw new Error("Selection components must sit inside ProductsSelectionProvider");
  return value;
}

/** One shared empty list, so a stale scope does not mint a fresh array on every render. */
const NO_IDS: readonly string[] = [];

interface Held {
  /** The URL the ids were picked on: a tab, filter, sort or page change makes the selection stale. */
  readonly scope: string;
  readonly ids: readonly string[];
  readonly notice: "tooMany" | null;
}

/**
 * The Products list selection (the Orders one's pattern, capped at 50 like the bulk API). It belongs to ONE
 * URL: any change of tab, filter, search, sort or page starts empty, while a refresh of the same URL (the
 * server action revalidates after a bulk run) keeps it, so products that failed stay selected and listed.
 */
export function ProductsSelectionProvider({ children }: { readonly children: ReactNode }) {
  const scope = useSearchParams().toString();
  const [held, setHeld] = useState<Held>({ scope, ids: [], notice: null });
  const ids = held.scope === scope ? held.ids : NO_IDS;
  const notice = held.scope === scope ? held.notice : null;

  // Always compute from the latest ids, never a stale closure, and never revive another URL's selection.
  const update = useCallback(
    (change: (current: readonly string[]) => Pick<Held, "ids" | "notice">) => {
      setHeld((previous) => {
        const base = previous.scope === scope ? previous.ids : [];
        return { scope, ...change(base) };
      });
    },
    [scope],
  );

  const toggle = useCallback(
    (productId: string, checked: boolean) => {
      update((current) => {
        if (!checked) return { ids: current.filter((id) => id !== productId), notice: null };
        if (current.includes(productId)) return { ids: current, notice: null };
        if (current.length >= MAX_BULK_PRODUCTS) return { ids: current, notice: "tooMany" };
        return { ids: [...current, productId], notice: null };
      });
    },
    [update],
  );
  const setAll = useCallback(
    (productIds: readonly string[]) => {
      update(() => ({
        ids: productIds.slice(0, MAX_BULK_PRODUCTS),
        notice: productIds.length > MAX_BULK_PRODUCTS ? "tooMany" : null,
      }));
    },
    [update],
  );
  const remove = useCallback(
    (productIds: readonly string[]) => {
      update((current) => ({
        ids: current.filter((id) => !productIds.includes(id)),
        notice: null,
      }));
    },
    [update],
  );
  const clear = useCallback(() => update(() => ({ ids: [], notice: null })), [update]);

  const value = useMemo(
    () => ({ ids, notice, toggle, setAll, remove, clear }),
    [ids, notice, toggle, setAll, remove, clear],
  );
  return <SelectionContext.Provider value={value}>{children}</SelectionContext.Provider>;
}

/** The row's checkbox. Its cell sits beside the title link, never inside it. */
export function ProductSelectCheckbox({
  productId,
  name,
  t,
}: {
  readonly productId: string;
  readonly name: string;
  readonly t: Dictionary;
}) {
  const { ids, toggle } = useProductsSelection();
  return (
    <input
      type="checkbox"
      className="accent-primary size-4"
      aria-label={t.productsList.selection.selectRow.replace("{name}", name)}
      checked={ids.includes(productId)}
      onChange={(event) => toggle(productId, event.currentTarget.checked)}
    />
  );
}

/** The header checkbox: selects (or clears) the products on THIS page; indeterminate for a partial pick. */
export function ProductsSelectAllCheckbox({
  pageIds,
  t,
}: {
  readonly pageIds: readonly string[];
  readonly t: Dictionary;
}) {
  const { ids, setAll, remove } = useProductsSelection();
  const ref = useRef<HTMLInputElement>(null);
  const selectedOnPage = pageIds.filter((id) => ids.includes(id)).length;
  const all = pageIds.length > 0 && selectedOnPage === pageIds.length;

  useEffect(() => {
    if (ref.current !== null) ref.current.indeterminate = selectedOnPage > 0 && !all;
  }, [selectedOnPage, all]);

  return (
    <input
      ref={ref}
      type="checkbox"
      className="accent-primary size-4"
      aria-label={t.productsList.selection.selectAll}
      checked={all}
      onChange={(event) => (event.currentTarget.checked ? setAll(pageIds) : remove(pageIds))}
    />
  );
}
