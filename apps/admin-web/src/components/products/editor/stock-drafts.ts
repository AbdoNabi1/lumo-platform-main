"use client";

import { useCallback, useMemo, useState } from "react";
import type { StockLineResult } from "@/lib/api/mutation";

/**
 * The editor's typed stock quantities, outside the cards that draw them (wave 3a-1).
 *
 * Why they live here and not in each input's own state: a Save posts only the quantities the
 * merchant TOUCHED, so a number typed once never overwrites stock that changed since (a sale, a
 * receipt from another tab). That needs, per input, the value it was loaded with (its baseline) and
 * what is typed now (its draft). Both must survive a server refresh and a card re-mounting, and
 * both must follow the TARGET of the input, never its position: a variants-table row is identified
 * by its stable row key and a location, the single variant by its id and a location. The input's
 * current `name` (`row-2-available`, `available-<id>`) is only projected from that identity when
 * the form data is built.
 */

/** A quantity that has been typed in: the value it started from, and what it holds now. */
export interface StockDraftEntry {
  readonly baseline: string;
  readonly draft: string;
}

/** What a submit took from one touched input, so the result can find it again. */
export interface StockSubmission {
  readonly identity: string;
  readonly text: string;
}

/** The quantity inputs: the single variant's, per location or lone, and a variants-table row's. */
export const QUANTITY_FIELD = /^(?:available|available-.+|row-\d+-available)$/;

export function isQuantityField(name: string): boolean {
  return QUANTITY_FIELD.test(name);
}

/**
 * The target a quantity input edits. `scope` separates the single variant's card from the table;
 * `subject` is the variant id (single) or the row key (table); `locationId` is `null` while the shop
 * has no location yet.
 */
export function stockIdentity(
  scope: "single" | "row",
  subject: string,
  locationId: string | null,
): string {
  return `${scope}:${subject}@${locationId ?? ""}`;
}

export interface StockDrafts {
  /** The text an input shows: its draft while it has one, else the server's current value. */
  readonly value: (identity: string, server: string) => string;
  /** Whether the merchant changed this input away from the value it started from. */
  readonly touched: (identity: string) => boolean;
  /** Types into an input. `server` is the value it shows when untouched, which becomes its baseline. */
  readonly type: (identity: string, next: string, server: string) => void;
  /**
   * Settles the lines of a save. A saved line whose draft is unchanged since the submit is adopted
   * (the input follows the server again); a refused line, or one typed over meanwhile, keeps its
   * draft. A draft of the lone `available` moves to the location the save registered for it.
   */
  readonly apply: (
    lines: readonly StockLineResult[],
    submitted: ReadonlyMap<string, StockSubmission>,
  ) => void;
}

type Entries = Readonly<Record<string, StockDraftEntry>>;

function without(entries: Entries, identity: string): Entries {
  if (!(identity in entries)) return entries;
  const { [identity]: _dropped, ...rest } = entries;
  return rest;
}

export function useStockDrafts(): StockDrafts {
  const [entries, setEntries] = useState<Entries>({});

  const type = useCallback((identity: string, next: string, server: string) => {
    setEntries((current) => {
      const baseline = current[identity]?.baseline ?? server;
      // Back to where it started, with the server still there: nothing is touched, nothing to keep.
      if (next === baseline && next === server) return without(current, identity);
      return { ...current, [identity]: { baseline, draft: next } };
    });
  }, []);

  const apply = useCallback(
    (lines: readonly StockLineResult[], submitted: ReadonlyMap<string, StockSubmission>) => {
      setEntries((current) => {
        let next = current;
        for (const line of lines) {
          const sent = submitted.get(line.field);
          if (sent === undefined) continue;
          let identity = sent.identity;
          // The shop had no location and the save registered one: the lone input is now that
          // location's, and what was typed in it goes with it.
          if (identity.endsWith("@") && line.locationId !== null) {
            const moved = `${identity}${line.locationId}`;
            const entry = next[identity];
            if (entry !== undefined && next[moved] === undefined) {
              next = { ...without(next, identity), [moved]: entry };
            }
            identity = moved;
          }
          if (line.outcome !== "saved") continue;
          const entry = next[identity];
          if (entry === undefined) continue;
          if (entry.draft === sent.text) {
            // Unchanged since the submit and now the server's value: it follows the server again.
            next = without(next, identity);
          } else if (line.available !== undefined) {
            // Typed over while the save ran: the draft stays, measured against what was saved.
            next = {
              ...next,
              [identity]: { baseline: String(line.available), draft: entry.draft },
            };
          }
        }
        return next;
      });
    },
    [],
  );

  return useMemo<StockDrafts>(
    () => ({
      value: (identity, server) => entries[identity]?.draft ?? server,
      touched: (identity) => {
        const entry = entries[identity];
        return entry !== undefined && entry.draft !== entry.baseline;
      },
      type,
      apply,
    }),
    [entries, type, apply],
  );
}

/**
 * Edit mode posts a quantity only when the merchant touched it: every other `available`,
 * `available-<warehouseId>` and `row-<index>-available` key leaves the form data, so a Save never
 * writes back a number the page remembered. Nothing else is removed. Create mode keeps them all
 * (an opening quantity is typed on purpose).
 */
export function deleteUntouchedQuantities(data: FormData, touchedNames: ReadonlySet<string>): void {
  for (const name of new Set(Array.from(data.keys()))) {
    if (isQuantityField(name) && !touchedNames.has(name)) data.delete(name);
  }
}

/**
 * Prepares the page's form data: finds the touched quantity inputs (each carries its target in
 * `data-stock-identity`) and, in edit mode, drops the untouched ones. What it returns says which
 * posted name stands for which target, so the save's result can be matched back to it.
 */
export function prepareQuantities(
  form: HTMLFormElement,
  data: FormData,
  drafts: StockDrafts,
  mode: "create" | "edit",
): ReadonlyMap<string, StockSubmission> {
  const submitted = new Map<string, StockSubmission>();
  for (const element of Array.from(form.elements)) {
    if (!(element instanceof HTMLInputElement) || !isQuantityField(element.name)) continue;
    const identity = element.dataset["stockIdentity"];
    if (identity !== undefined && drafts.touched(identity)) {
      submitted.set(element.name, { identity, text: element.value });
    }
  }
  if (mode === "edit") deleteUntouchedQuantities(data, new Set(submitted.keys()));
  return submitted;
}

/** The identity a save's line was posted for (see `stockIdentity`); `null` when it has no target yet. */
export function identityOfLine(line: StockLineResult): string | null {
  const subject = line.rowKey ?? line.variantId;
  if (subject === null) return null;
  return stockIdentity(line.rowKey === null ? "single" : "row", subject, line.locationId);
}

/**
 * The message for a refused line of this target, from the save's own result (never from an input
 * name, which is a position and can point at another row once the table has changed).
 */
export function refusedMessage(
  lines: readonly StockLineResult[] | undefined,
  errors: Readonly<Record<string, string>>,
  identity: string,
): string | undefined {
  const line = lines?.find(
    (candidate) => candidate.outcome === "refused" && identityOfLine(candidate) === identity,
  );
  return line === undefined ? undefined : errors[line.field];
}
