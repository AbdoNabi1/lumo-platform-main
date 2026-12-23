"use client";

import { createContext, useCallback, useContext, useEffect, useId } from "react";

/** Who holds the page's one dialog; `null` while none is open or opening. */
export const DialogSlotContext = createContext<{ current: string | null }>({ current: null });

/**
 * Wave 3b-1b-3 — one dialog on the page. It is reserved on the press that asks for it, before anything is awaited, so
 * no second one can open behind or over it.
 */
export function useDialogSlot() {
  const holder = useContext(DialogSlotContext);
  const id = useId();
  /** `false` while any dialog, of this owner or another, is open or opening: the press then does nothing. */
  const reserve = useCallback(() => {
    if (holder.current !== null) return false;
    holder.current = id;
    return true;
  }, [holder, id]);
  const release = useCallback(() => {
    if (holder.current === id) holder.current = null;
  }, [holder, id]);
  useEffect(() => release, [release]);
  return { reserve, release };
}
