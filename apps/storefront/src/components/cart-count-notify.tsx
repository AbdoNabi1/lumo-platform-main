"use client";

import { useEffect } from "react";
import { notifyCartChanged } from "@/lib/cart-count";

/**
 * Tells the mounted header to re-read the cart-count cookie once, on arrival. Used by a page a Server
 * Action redirects to after it already wrote the cookie (a recovery-link claim): the header lives in
 * the cached shell and does not remount across the redirect, so without this it would keep showing the
 * old count until the next focus. Reads and writes nothing itself. Renders nothing.
 */
export function CartCountNotify() {
  useEffect(() => {
    notifyCartChanged();
  }, []);
  return null;
}
