"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { readCartWriteStamp } from "@/lib/cart-count";

/**
 * Makes /cart heal itself. An add (or any client-side cart write) no longer re-renders the page it
 * happens on, so Next's client Router Cache can still hold the /cart rendered BEFORE it and hand it
 * back on Back. Every client cart write raises a stamp cookie; the page echoes the stamp it was
 * rendered under (`renderedStamp`). When that is lower than the cookie's, this render is stale: on
 * mount and on `pageshow` (history restore, bfcache) it calls `router.refresh()` for the real cart,
 * and until the fresh render arrives the old lines are inert and marked busy, not trusted.
 *
 * At most one refresh per newer stamp per mount, so a server that cannot read the cookie cannot loop.
 * Wraps the whole page body (lines, the empty panel, the error panel) because a restored EMPTY cart
 * is just as wrong after an add. Its wrapper is `display: contents`: layout is unchanged.
 */
export function CartFreshness({
  renderedStamp,
  children,
}: {
  readonly renderedStamp: number;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const [stale, setStale] = useState(false);
  const refreshedFor = useRef(0);

  useEffect(() => {
    const check = (): void => {
      const latest = readCartWriteStamp(document.cookie);
      if (renderedStamp >= latest) {
        setStale(false);
        return;
      }
      setStale(true);
      if (refreshedFor.current >= latest) return;
      refreshedFor.current = latest;
      router.refresh();
    };
    check();
    window.addEventListener("pageshow", check);
    return () => window.removeEventListener("pageshow", check);
  }, [renderedStamp, router]);

  return (
    <div className="contents" aria-busy={stale ? true : undefined} inert={stale ? true : undefined}>
      {children}
    </div>
  );
}
