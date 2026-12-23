"use client";

import { useEffect, useState } from "react";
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
 * what a press would ask now is closed for good while nothing was sent from it, and can send nothing afterwards (a
 * refusal stays to be read). A first send never becomes a resend, or the reverse.
 */
export function useConfirm<P>({
  now,
  over,
  succeeded,
}: {
  readonly now: Asked<P> | null;
  /** Nothing at all is left to confirm: finished, the permission or the card is gone. */
  readonly over: boolean;
  readonly succeeded: boolean;
}) {
  const { reserve, release } = useDialogSlot();
  const [ticket, setTicket] = useState<(Asked<P> & { readonly sent: boolean }) | null>(null);
  const stands = ticket !== null && now !== null && now.basis === ticket.basis;
  // adjusted while rendering: the dialog never shows a frame of something that is no longer so
  if (ticket !== null && (over || (!ticket.sent && !stands))) setTicket(null);
  useEffect(() => {
    if (succeeded) setTicket(null);
  }, [succeeded]);
  useEffect(() => {
    if (ticket === null) release();
  }, [ticket, release]);

  return {
    ticket,
    stands,
    ask: () => {
      if (now === null || !reserve()) return;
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
