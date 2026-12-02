"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";

/**
 * Every app-owned move away from the current Inventory view (a filter, a location, a page) goes through
 * `push`, so ONE place decides whether it may happen. Today it just navigates; the pending-changes guard
 * wraps this same seam.
 */
export function useInventoryNavigation(): {
  readonly pathname: string;
  readonly search: string;
  readonly push: (queryString: string) => void;
} {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  return {
    pathname,
    search,
    push: (queryString) => {
      router.push(queryString.length === 0 ? pathname : `${pathname}?${queryString}`);
    },
  };
}
