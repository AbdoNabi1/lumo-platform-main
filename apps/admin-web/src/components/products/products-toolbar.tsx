"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { SearchIcon } from "lucide-react";
import { Button, Input, Label, NativeSelect } from "@platform/ui";
import {
  DEFAULT_PRODUCTS_SORT,
  PRODUCT_STATUS_VALUES,
  PRODUCTS_SORT_VALUES,
  withProductParams,
} from "@/lib/products/products-list-params";
import type { Dictionary } from "@/messages/en";

const SEARCH_DEBOUNCE_MS = 350;

export interface VendorOption {
  readonly id: string;
  readonly name: string;
}

/**
 * A text box whose value reaches the URL 350 ms after the last keystroke. The pushed query string is read
 * from a ref, so a late debounce never overwrites a newer tab, filter or sort the merchant chose meanwhile.
 */
function DebouncedParamInput({
  id,
  param,
  type,
  label,
  placeholder,
  className,
  srOnlyLabel,
  search,
  push,
  latestSearch,
}: {
  readonly id: string;
  readonly param: string;
  readonly type: "search" | "text";
  readonly label: string;
  readonly placeholder: string;
  readonly className?: string;
  readonly srOnlyLabel?: boolean;
  readonly search: string;
  readonly push: (query: string) => void;
  readonly latestSearch: { readonly current: string };
}) {
  const urlValue = new URLSearchParams(search).get(param) ?? "";
  const [value, setValue] = useState(urlValue);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setValue(urlValue);
  }, [urlValue]);

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );

  const change = (next: string) => {
    setValue(next);
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      push(withProductParams(latestSearch.current, { [param]: next.trim() }));
    }, SEARCH_DEBOUNCE_MS);
  };

  return (
    <div className={className}>
      <Label
        htmlFor={id}
        className={srOnlyLabel === true ? "sr-only" : "text-muted-foreground text-xs"}
      >
        {label}
      </Label>
      <div className="relative">
        {type === "search" && (
          <SearchIcon
            aria-hidden="true"
            className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
          />
        )}
        <Input
          id={id}
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={(event) => change(event.target.value)}
          className={type === "search" ? "ps-9" : undefined}
        />
      </div>
    </div>
  );
}

/**
 * Search, the Status / Vendor / Product type / Tag filters and the sort of the Products list. Everything
 * lives in the URL (`?q=&status=&vendor=&type=&tag=&sort=`); every change drops `after` and `stack` (a new
 * filter starts on page 1) and keeps unrelated params. Same debounce/URL-sync pattern as the other lists.
 */
export function ProductsToolbar({
  t,
  vendors,
}: {
  readonly t: Dictionary;
  readonly vendors: readonly VendorOption[];
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const copy = t.productsList.filters;
  const params = new URLSearchParams(search);

  // The latest URL, read by the debounced callbacks so they never push over a newer choice.
  const latestSearch = useRef(search);
  latestSearch.current = search;

  const push = (query: string) =>
    router.push(query.length === 0 ? pathname : `${pathname}?${query}`);
  const set = (next: Record<string, string | undefined>) => push(withProductParams(search, next));

  const vendor = params.get("vendor") ?? "";
  const known = vendors.some((option) => option.id === vendor);
  const filtering = ["q", "status", "vendor", "type", "tag"].some(
    (key) => (params.get(key) ?? "").length > 0,
  );

  return (
    <div role="group" aria-label={copy.label} className="flex flex-wrap items-end gap-3">
      <DebouncedParamInput
        id="products-search"
        param="q"
        type="search"
        label={t.productsPage.searchPlaceholder}
        placeholder={t.productsPage.searchPlaceholder}
        srOnlyLabel
        className="w-full max-w-sm"
        search={search}
        push={push}
        latestSearch={latestSearch}
      />

      <div className="flex flex-col gap-1">
        <Label htmlFor="products-status" className="text-muted-foreground text-xs">
          {copy.status}
        </Label>
        <NativeSelect
          id="products-status"
          value={params.get("status") ?? ""}
          onChange={(event) => set({ status: event.target.value })}
          className="min-w-40"
        >
          <option value="">{copy.anyStatus}</option>
          {PRODUCT_STATUS_VALUES.map((status) => (
            <option key={status} value={status}>
              {t.productStatus[status]}
            </option>
          ))}
        </NativeSelect>
      </div>

      {(vendors.length > 0 || vendor.length > 0) && (
        <div className="flex flex-col gap-1">
          <Label htmlFor="products-vendor" className="text-muted-foreground text-xs">
            {copy.vendor}
          </Label>
          <NativeSelect
            id="products-vendor"
            value={vendor}
            onChange={(event) => set({ vendor: event.target.value })}
            className="min-w-44"
          >
            <option value="">{copy.anyVendor}</option>
            {vendors.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
            {vendor.length > 0 && !known && <option value={vendor}>{vendor}</option>}
          </NativeSelect>
        </div>
      )}

      <DebouncedParamInput
        id="products-type"
        param="type"
        type="text"
        label={copy.type}
        placeholder={copy.typePlaceholder}
        className="flex w-40 flex-col gap-1"
        search={search}
        push={push}
        latestSearch={latestSearch}
      />
      <DebouncedParamInput
        id="products-tag"
        param="tag"
        type="text"
        label={copy.tag}
        placeholder={copy.tagPlaceholder}
        className="flex w-36 flex-col gap-1"
        search={search}
        push={push}
        latestSearch={latestSearch}
      />

      <div className="flex flex-col gap-1">
        <Label htmlFor="products-sort" className="text-muted-foreground text-xs">
          {copy.sort}
        </Label>
        <NativeSelect
          id="products-sort"
          value={
            PRODUCTS_SORT_VALUES.find((sort) => sort === params.get("sort")) ??
            DEFAULT_PRODUCTS_SORT
          }
          onChange={(event) => set({ sort: event.target.value })}
          className="min-w-40"
        >
          {PRODUCTS_SORT_VALUES.map((sort) => (
            <option key={sort} value={sort}>
              {copy.sortOptions[sort]}
            </option>
          ))}
        </NativeSelect>
      </div>

      {filtering && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => set({ q: "", status: "", vendor: "", type: "", tag: "" })}
        >
          {copy.clear}
        </Button>
      )}
    </div>
  );
}
