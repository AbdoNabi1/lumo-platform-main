"use client";

import type { ReactNode } from "react";
import { canonicalRef } from "@/lib/returns/check";
import type { ReturnDispositionValue, ReturnLineStockDto } from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import { dispositionText } from "./accept-line";
import { LineLabel, type LineName } from "./line-label";
import { sentence } from "./sentence";

export interface ResultLine {
  readonly ref: string;
  readonly disposition: ReturnDispositionValue;
  /** `null` for a return accepted before stock effects were recorded. */
  readonly stock: ReturnLineStockDto | null;
}

function stockText(stock: ReturnLineStockDto | null, t: Dictionary): string {
  const copy = t.returnAccept;
  if (stock === null) return copy.effectUnknown;
  const template = {
    restocked: copy.restocked,
    capped: copy.capped,
    no_recorded_deduction: copy.noDeduction,
    no_stock_effect: copy.noStockEffect,
  }[stock.outcome];
  return template
    .replace("{applied}", String(stock.appliedQuantity))
    .replace("{requested}", String(stock.requestedQuantity))
    .replace("{shortfall}", String(stock.shortfall));
}

/** What the SERVER did, line by line, and who decided it. A location is named only if this screen knows its name. */
export function AcceptResult({
  lines,
  nameOf,
  places,
  by,
  t,
}: {
  readonly lines: readonly ResultLine[];
  readonly nameOf: (ref: string) => LineName;
  readonly places: Readonly<Record<string, string | null>>;
  /** Who decided and when; absent until the list says. */
  readonly by: ReactNode;
  readonly t: Dictionary;
}) {
  const copy = t.returnAccept;
  return (
    <section aria-label={copy.resultTitle} className="flex flex-col gap-1 text-sm">
      <p className="font-medium">{copy.resultTitle}</p>
      <ul className="flex flex-col gap-1">
        {lines.map((line) => {
          const warehouse = line.stock?.warehouseId;
          const place = warehouse ? places[canonicalRef(warehouse)] : undefined;
          return (
            <li key={line.ref}>
              <LineLabel line={nameOf(line.ref)} /> — {dispositionText(line.disposition, t)}.{" "}
              {stockText(line.stock, t)}
              {place && <> {sentence(copy.at, { name: <bdi dir="auto">{place}</bdi> })}</>}
            </li>
          );
        })}
      </ul>
      {by !== null && <p className="text-muted-foreground">{by}</p>}
    </section>
  );
}
