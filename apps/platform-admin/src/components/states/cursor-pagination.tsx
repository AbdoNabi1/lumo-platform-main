"use client";

import type { ReactElement } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Button } from "@platform/ui";

export interface CursorPaginationLabels {
  readonly previous: string;
  readonly next: string;
}

/**
 * Cursor-only pagination (adapted from admin-web's `OrdersPagination`; the algorithm is unchanged,
 * the labels are props). The backend has only a forward `after` cursor, so "Previous" is a back-stack
 * of earlier cursors kept in the `stack` URL param (each entry is the `after` value that produced that
 * earlier page, `""` meaning "the first page"). This keeps the URL shareable and back-button safe.
 *
 * Every other query param (`q`, `status`, …) is preserved. A later page that came back EMPTY still
 * shows an enabled "Previous", so the reader is never stranded on a blank page.
 */
export function CursorPagination({
  hasNextPage,
  endCursor,
  labels,
}: {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
  readonly labels: CursorPaginationLabels;
}): ReactElement | null {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  const currentAfter = searchParams.get("after") ?? "";
  const stack = searchParams.get("stack");
  const stackEntries = stack !== null && stack.length > 0 ? stack.split(",") : [];
  const canGoBack = currentAfter.length > 0 || stackEntries.length > 0;

  const goNext = () => {
    if (endCursor === null) return;
    const params = new URLSearchParams(searchParams.toString());
    params.set("stack", [...stackEntries, currentAfter].join(","));
    params.set("after", endCursor);
    router.push(`${pathname}?${params.toString()}`);
  };

  const goPrevious = () => {
    const params = new URLSearchParams(searchParams.toString());
    const previous = [...stackEntries];
    const target = previous.pop() ?? "";
    if (previous.length > 0) {
      params.set("stack", previous.join(","));
    } else {
      params.delete("stack");
    }
    if (target.length > 0) {
      params.set("after", target);
    } else {
      params.delete("after");
    }
    router.push(`${pathname}?${params.toString()}`);
  };

  if (!canGoBack && !hasNextPage) {
    return null;
  }

  return (
    <div className="flex items-center justify-end gap-2">
      <Button variant="outline" size="sm" onClick={goPrevious} disabled={!canGoBack}>
        <ChevronLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
        {labels.previous}
      </Button>
      <Button variant="outline" size="sm" onClick={goNext} disabled={!hasNextPage}>
        {labels.next}
        <ChevronRightIcon aria-hidden="true" className="rtl:-scale-x-100" />
      </Button>
    </div>
  );
}
