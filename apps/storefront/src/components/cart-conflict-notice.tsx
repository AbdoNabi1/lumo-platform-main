"use client";

import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import type { Dictionary } from "@/messages/en";

type ConflictState = {
  readonly begin: () => object;
  readonly finish: (token: object, conflict: boolean) => boolean;
  readonly visible: boolean;
};
const ConflictContext = createContext<ConflictState | null>(null);

export function CartConflictProvider({ children }: { readonly children: ReactNode }) {
  const [visible, setVisible] = useState(false);
  const latest = useRef<object | null>(null);
  function begin(): object {
    const token = {};
    latest.current = token;
    setVisible(false);
    return token;
  }
  function finish(token: object, conflict: boolean): boolean {
    if (latest.current !== token) return false;
    latest.current = null;
    setVisible(conflict);
    return true;
  }
  return (
    <ConflictContext.Provider value={{ begin, finish, visible }}>
      {children}
    </ConflictContext.Provider>
  );
}

export function useCartConflict() {
  return useContext(ConflictContext);
}

export function CartConflictNotice({ t }: { readonly t: Dictionary }) {
  const conflict = useCartConflict();
  if (!conflict?.visible) return null;
  return (
    <p role="alert" className="text-destructive text-xs">
      {t.checkout.cartConflict}{" "}
      <a href="/cart" className="font-medium underline">
        {t.checkout.backToCart}
      </a>
    </p>
  );
}
