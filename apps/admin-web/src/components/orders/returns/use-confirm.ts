"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { useDialogSlot } from "./dialog-slot";

/** What a press on the trigger would ask to have confirmed right now. */
export interface Asked<P> {
  /** Everything that must still be so for the confirm to send what was reviewed, first send or resend included. */
  readonly basis: string;
  readonly mode: "first" | "resend";
  /** What the dialog shows, and what is posted. */
  readonly payload: P;
}

/**
 * Wave 3b-1b-3 — a confirm belongs to what it was opened for. The press takes a ticket. A ticket that no longer matches
 * what a press would ask now is closed for good while nothing was sent from it. After a send it stays to show the
 * refusal; once it no longer matches it is spent, and stays spent. A first send never becomes a resend, or the reverse.
 */
export function useConfirm<P>({
  now,
  over,
  busy,
  succeeded,
}: {
  readonly now: Asked<P> | null;
  /** Nothing at all is left to confirm: finished, the permission or the card is gone. */
  readonly over: boolean;
  /** A send of this owner is out: what stands is judged again when it is answered. */
  readonly busy: boolean;
  readonly succeeded: boolean;
}) {
  const { reserve, release } = useDialogSlot();
  const [ticket, setTicket] = useState<
    (Asked<P> & { readonly sent: boolean; readonly spent?: true }) | null
  >(null);
  /** Counts the presses: one whose ticket never reached the screen still has a slot to give back. */
  const [asks, setAsks] = useState(0);
  const matches = ticket !== null && now !== null && now.basis === ticket.basis;
  const stands = matches && !ticket.spent;
  // adjusted while rendering: the dialog never shows a frame of something that is no longer so
  if (ticket !== null && (over || (!ticket.sent && !stands))) setTicket(null);
  else if (ticket?.sent && !ticket.spent && !busy && !matches) {
    setTicket({ ...ticket, spent: true });
  }
  useEffect(() => {
    if (succeeded) setTicket(null);
  }, [succeeded]);
  useLayoutEffect(() => {
    if (ticket === null) release();
  }, [ticket, asks, release]);

  return {
    ticket,
    stands,
    ask: () => {
      if (now === null || !reserve()) return;
      setAsks((count) => count + 1);
      setTicket({ ...now, sent: false });
    },
    close: () => {
      setTicket(null);
      release();
    },
    /** `send` gets what stands now, which is what the ticket was taken for plus what was typed in the dialog. */
    confirm: (send: (payload: P) => void) => {
      if (ticket === null || now === null || !stands) return;
      setTicket({ ...ticket, sent: true });
      send(now.payload);
    },
  };
}
