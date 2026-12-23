"use client";

import type { ReactNode } from "react";
import { canonicalRef } from "@/lib/returns/check";
import type { PendingAcceptLine } from "@/lib/returns/pending-operation";
import type { Dictionary } from "@/messages/en";
import { dispositionText } from "./accept-line";
import { LineLabel, type LineName } from "./line-label";

/**
 * The choices as they will be, or were, sent: line, quantity, choice and location. A stock row whose name this screen
 * no longer knows is said to be the one chosen then; an id is never shown.
 */
export function AcceptChosen({
  lines,
  nameOf,
  quantityOf,
  places,
  note,
  t,
}: {
  readonly lines: readonly PendingAcceptLine[];
  readonly nameOf: (ref: string) => LineName;
  readonly quantityOf: (ref: string) => number | undefined;
  /** Canonical stock row or warehouse id -> its name, as previews in this mount gave it. */
  readonly places: Readonly<Record<string, string | null>>;
  /** What else is said of a line before it is confirmed. */
  readonly note?: (ref: string) => ReactNode;
  readonly t: Dictionary;
}) {
  const copy = t.returnAccept;
  const place = (itemId: string) => {
    const id = canonicalRef(itemId);
    return Object.hasOwn(places, id) ? (places[id] ?? copy.unnamedLocation) : copy.locationThen;
  };
  return (
    <ul aria-label={copy.chosen} className="flex flex-col gap-1 text-sm">
      {lines.map((line) => (
        <li key={line.ref}>
          <LineLabel line={nameOf(line.ref)} />{" "}
          <span className="tabular-nums">× {quantityOf(line.ref)}</span> —{" "}
          {dispositionText(line.disposition, t)}
          {line.itemId !== null && (
            <>
              {" · "}
              <bdi dir="auto">{place(line.itemId)}</bdi>
            </>
          )}
          {note?.(line.ref)}
        </li>
      ))}
    </ul>
  );
}
