"use client";

import { useRef, useState } from "react";
import {
  discardPending,
  tabStorage,
  type PendingRead,
  type PendingScope,
} from "@/lib/returns/pending-operation";
import type { Dictionary } from "@/messages/en";
import { useDialogSlot } from "./dialog-slot";
import { keepDenial, unsettledOf, type Unsettled } from "./unsettled";

/**
 * Wave 3b-1b-3 — the explicit discard of an operation's saved attempt: what the dialog was opened on, and the removal
 * of exactly that text. It sends nothing.
 */
export function useDiscard({
  scope,
  t,
  unsettled,
  lock,
  epoch,
  reconcile,
  failed,
  setUnsettled,
  setProblem,
  dismissNotice,
}: {
  readonly scope: PendingScope | null;
  readonly t: Dictionary;
  /** What the screen knows of the attempt. */
  readonly unsettled: Unsettled | null;
  /** Held while a submit is out. */
  readonly lock: { readonly current: boolean };
  /** Counts every later read of the slot; a read that was overtaken decides nothing. */
  readonly epoch: { current: number };
  readonly reconcile: (at: PendingScope, current: () => boolean) => Promise<PendingRead | null>;
  readonly failed: (text: string) => void;
  readonly setUnsettled: (unsettled: Unsettled | null) => void;
  readonly setProblem: (text: string | null) => void;
  readonly dismissNotice: () => void;
}) {
  const [discarding, setDiscarding] = useState<{ readonly changed: boolean } | null>(null);
  /** What the dialog was last opened on; it outlives the close, so the text cannot change as the dialog leaves. */
  const [discardOfDenial, setDiscardOfDenial] = useState<Unsettled["denial"]>(null);
  /** Open from the press on Start over / Forget until the dialog is gone. */
  const dialogOpen = useRef(false);
  /** The slot's text behind the discard dialog. It stays here: never rendered, logged or put in state. */
  const shown = useRef<string | null>(null);
  const { reserve, release } = useDialogSlot();

  const closeDiscard = () => {
    epoch.current += 1;
    shown.current = null;
    dialogOpen.current = false;
    release();
    setDiscarding(null);
  };

  /** Shows what is in the slot now in the discard dialog, or closes it when there is nothing to give up. */
  const showSlot = async (changed: boolean) => {
    if (scope === null) return;
    const mine = ++epoch.current;
    shown.current = null;
    const now = await reconcile(scope, () => mine === epoch.current);
    if (now === null) return;
    if (now.status === "unavailable") return closeDiscard();
    if (now.status === "none") {
      closeDiscard();
      return failed(t.returnOps.settledElsewhere);
    }
    shown.current = now.observed;
    setDiscardOfDenial(keepDenial(unsettled, unsettledOf(now))?.denial ?? null);
    setDiscarding({ changed });
  };

  return {
    discarding,
    discardOfDenial,
    dialogOpen,
    openDiscard: async () => {
      if (lock.current || dialogOpen.current || !reserve()) return;
      dialogOpen.current = true;
      await showSlot(false);
    },
    cancelDiscard: closeDiscard,
    /** Gives the key up only if the slot still holds exactly what the dialog was opened on. */
    confirmDiscard: (): boolean => {
      const seen = shown.current;
      if (scope === null || seen === null) return false;
      const result = discardPending(tabStorage(), scope, seen).status;
      if (result === "kept") {
        setDiscarding({ changed: true });
        void showSlot(true);
        return false;
      }
      closeDiscard();
      if (result === "unavailable") {
        setProblem(t.returnOps.storage);
        return false;
      }
      setUnsettled(null);
      setProblem(null);
      if (result === "gone") {
        failed(t.returnOps.settledElsewhere);
        return false;
      }
      dismissNotice();
      return true;
    },
  };
}
