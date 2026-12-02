"use client";

import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@platform/ui";
import type { Dictionary } from "@/messages/en";
import { useInventoryNavigation } from "./use-inventory-navigation";

/**
 * Cursor-only pagination (the `?after=` cursor plus a `?stack=` trail of earlier cursors for Previous),
 * the same technique as `ProductsPagination`. It renders on an EMPTY later page too, so a page that went
 * empty (stock deleted meanwhile) can still be left; it renders nothing only on page 1 with no next page.
 */
export function StockLevelsPagination({
  hasNextPage,
  endCursor,
  t,
}: {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
  readonly t: Dictionary;
}) {
  const { search, push } = useInventoryNavigation();
  const params = new URLSearchParams(search);
  const currentAfter = params.get("after") ?? "";
  const stack = params.get("stack");
  const stackEntries = stack !== null && stack.length > 0 ? stack.split(",") : [];
  const canGoBack = currentAfter.length > 0 || stackEntries.length > 0;

  if (!canGoBack && !hasNextPage) return null;

  const goNext = () => {
    if (endCursor === null) return;
    const next = new URLSearchParams(search);
    next.set("stack", [...stackEntries, currentAfter].join(","));
    next.set("after", endCursor);
    push(next.toString());
  };

  const goPrevious = () => {
    const next = new URLSearchParams(search);
    const previous = [...stackEntries];
    const target = previous.pop() ?? "";
    if (previous.length > 0) next.set("stack", previous.join(","));
    else next.delete("stack");
    if (target.length > 0) next.set("after", target);
    else next.delete("after");
    push(next.toString());
  };

  return (
    <div className="flex items-center justify-end gap-2">
      <Button variant="outline" size="sm" onClick={goPrevious} disabled={!canGoBack}>
        <ChevronLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
        {t.inventoryLevels.previous}
      </Button>
      <Button variant="outline" size="sm" onClick={goNext} disabled={!hasNextPage}>
        {t.inventoryLevels.next}
        <ChevronRightIcon aria-hidden="true" className="rtl:-scale-x-100" />
      </Button>
    </div>
  );
}
