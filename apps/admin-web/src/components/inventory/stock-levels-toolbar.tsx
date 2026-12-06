"use client";

import { useEffect, useRef, useState } from "react";
import { SearchIcon } from "lucide-react";
import { Input, Label, NativeSelect } from "@platform/ui";
import type { StockLocationDto } from "@/lib/api/inventory";
import { withParams } from "@/lib/inventory/stock-levels-params";
import type { Dictionary } from "@/messages/en";
import { useInventoryNavigation } from "./use-inventory-navigation";

const SEARCH_DEBOUNCE_MS = 350;

/**
 * Search, the location picker and the "Tracked only" toggle of the Inventory page. All three live in the
 * URL (`?q=&location=&tracked=true`); every change drops `after` and `stack` and keeps unrelated params.
 */
export function StockLevelsToolbar({
  t,
  locations,
}: {
  readonly t: Dictionary;
  readonly locations: readonly StockLocationDto[];
}) {
  const copy = t.inventoryLevels;
  const { search, push } = useInventoryNavigation();
  const params = new URLSearchParams(search);
  const currentLocation = params.get("location") ?? "";
  const trackedOnly = params.get("tracked") === "true";
  const urlQuery = params.get("q") ?? "";

  const [searchValue, setSearchValue] = useState(urlQuery);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The latest URL, read by the debounced callback so it never pushes over a newer location or toggle.
  const latestSearch = useRef(search);
  latestSearch.current = search;

  useEffect(() => {
    setSearchValue(urlQuery);
  }, [urlQuery]);

  useEffect(
    () => () => {
      if (debounceRef.current !== undefined) clearTimeout(debounceRef.current);
    },
    [],
  );

  const handleSearchChange = (value: string) => {
    setSearchValue(value);
    if (debounceRef.current !== undefined) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      push(withParams(latestSearch.current, { q: value.trim() }));
    }, SEARCH_DEBOUNCE_MS);
  };

  return (
    <div className="flex flex-wrap items-end gap-3">
      <div className="relative w-full max-w-sm">
        <SearchIcon
          aria-hidden="true"
          className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
        />
        <Label htmlFor="inventory-search" className="sr-only">
          {copy.searchLabel}
        </Label>
        <Input
          id="inventory-search"
          type="search"
          placeholder={copy.searchPlaceholder}
          value={searchValue}
          onChange={(event) => handleSearchChange(event.target.value)}
          className="ps-9"
        />
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor="inventory-location" className="text-muted-foreground text-xs">
          {copy.locationLabel}
        </Label>
        <NativeSelect
          id="inventory-location"
          value={currentLocation}
          onChange={(event) => push(withParams(search, { location: event.target.value }))}
          className="min-w-48"
        >
          <option value="">{copy.allLocations}</option>
          {locations.map((location) => (
            <option key={location.id} value={location.id}>
              {location.status === "active"
                ? location.name
                : `${location.name} (${copy.inactiveLocation})`}
            </option>
          ))}
        </NativeSelect>
      </div>

      <label className="flex h-9 items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="accent-primary size-4"
          checked={trackedOnly}
          onChange={(event) =>
            push(withParams(search, { tracked: event.target.checked ? "true" : undefined }))
          }
        />
        {copy.trackedOnly}
      </label>
    </div>
  );
}
