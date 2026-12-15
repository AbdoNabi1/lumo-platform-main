"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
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
const FreshnessCheck = createContext<() => void>(() => {});

export function useCartFreshnessCheck(): () => void {
  return useContext(FreshnessCheck);
}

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
  const current = useRef({ renderedStamp, router });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    current.current = { renderedStamp, router };
  }, [renderedStamp, router]);

  const check = useCallback((): void => {
    if (!mounted.current) return;
    const latest = readCartWriteStamp(document.cookie);
    if (current.current.renderedStamp >= latest) {
      setStale(false);
      return;
    }
    setStale(true);
    if (refreshedFor.current >= latest) return;
    refreshedFor.current = latest;
    current.current.router.refresh();
  }, []);

  useEffect(() => {
    mounted.current = true;
    check();
    window.addEventListener("pageshow", check);
    return () => {
      mounted.current = false;
      window.removeEventListener("pageshow", check);
    };
  }, [check, renderedStamp]);

  return (
    <FreshnessCheck.Provider value={check}>
      <div
        className="contents"
        aria-busy={stale ? true : undefined}
        inert={stale ? true : undefined}
      >
        {children}
      </div>
    </FreshnessCheck.Provider>
  );
}
