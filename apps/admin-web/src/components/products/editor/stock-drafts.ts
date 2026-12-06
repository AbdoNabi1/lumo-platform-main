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
 *
 * The message of a refused line lives here too, beside the draft it is about: it stays until that
 * line is saved or its draft goes, never because some other line was saved.
 */

/**
 * A quantity that has been typed in: the value it started from, and what it holds now. `pending`
 * is the text a running save took from it; while it is set, typing back to the baseline does not
 * forget the draft, because the save may move the baseline to exactly what was submitted.
 */
export interface StockDraftEntry {
  readonly baseline: string;
  readonly draft: string;
  readonly pending?: string;
  readonly unresolved?: boolean;
  readonly frozenText?: string;
}

/** What a submit took from one touched input, so the result can find it again. */
export interface StockSubmission {
  readonly identity: string;
  readonly text: string;
}

/** Drafts and failure messages to start from (a product whose opening stock was refused). */
export interface InitialStockDrafts {
  readonly entries: Readonly<Record<string, StockDraftEntry>>;
  readonly errors: Readonly<Record<string, string>>;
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

/** The parts of an identity (a row key may hold `@`, a location id never does). */
export function parseStockIdentity(identity: string): {
  readonly scope: "single" | "row";
  readonly subject: string;
  readonly locationId: string | null;
} {
  const colon = identity.indexOf(":");
  const at = identity.lastIndexOf("@");
  const location = identity.slice(at + 1);
  return {
    scope: identity.slice(0, colon) === "row" ? "row" : "single",
    subject: identity.slice(colon + 1, at),
    locationId: location === "" ? null : location,
  };
}

export interface StockDrafts {
  /**
   * The identity an input's draft lives under now. A draft moves from `single:<variant>@` to
   * `...@<location>` once a save names the location it registered; until the page shows that
   * location's own input, the lone input still draws and posts through the moved draft.
   */
  readonly canonical: (identity: string) => string;
  /** The text an input shows: its draft while it has one, else the server's current value. */
  readonly value: (identity: string, server: string) => string;
  /** Whether the merchant changed this input away from the value it started from. */
  readonly touched: (identity: string) => boolean;
  readonly locked: (identity: string) => boolean;
  /** Every identity that is touched now, whichever location or row it is for. */
  readonly touchedIdentities: readonly string[];
  /** The message of the refusal (or rejected number) this input is still showing. */
  readonly error: (identity: string) => string | undefined;
  /** Types into an input. `server` is the value it shows when untouched, which becomes its baseline. */
  readonly type: (identity: string, next: string, server: string) => void;
  /** A save took these quantities: one typed back to its baseline is kept until the save answers. */
  readonly begin: (submitted: ReadonlyMap<string, StockSubmission>) => void;
  /**
   * Settles what a save answered. A saved line becomes the baseline: a draft unchanged since the
   * submit then follows the server again, one typed over meanwhile stays, measured against what was
   * saved. A refused line keeps its draft and its message (`errors`, by posted name). A draft of the
   * lone `available` moves to the location the save registered for it.
   */
  readonly apply: (
    lines: readonly StockLineResult[],
    submitted: ReadonlyMap<string, StockSubmission>,
    errors?: Readonly<Record<string, string>>,
  ) => void;
  /** Forgets the drafts of the identities `keep` rejects (a row that is gone), and their messages. */
  readonly prune: (keep: (identity: string) => boolean) => void;
}

type Entries = Readonly<Record<string, StockDraftEntry>>;
type Errors = Readonly<Record<string, string>>;
interface State {
  readonly entries: Entries;
  readonly errors: Errors;
}

const EMPTY: State = { entries: {}, errors: {} };

/**
 * The identity a draft is kept under. An unqualified identity (`...@`) with no draft of its own
 * resolves to the draft that moved to the location a save registered for the same target.
 */
function movedIdentity(state: State, identity: string): string {
  if (!identity.endsWith("@")) return identity;
  if (state.entries[identity] !== undefined || state.errors[identity] !== undefined)
    return identity;
  const base = parseStockIdentity(identity);
  const keys = [...Object.keys(state.entries), ...Object.keys(state.errors)];
  for (const key of keys) {
    const target = parseStockIdentity(key);
    if (
      target.locationId !== null &&
      target.scope === base.scope &&
      target.subject === base.subject
    ) {
      return key;
    }
  }
  return identity;
}

function omit<T>(record: Readonly<Record<string, T>>, key: string): Readonly<Record<string, T>> {
  if (!(key in record)) return record;
  const { [key]: _dropped, ...rest } = record;
  return rest;
}

/** The identity is no longer typed in: it follows the server and has no message. */
function forget(state: State, identity: string): State {
  return { entries: omit(state.entries, identity), errors: omit(state.errors, identity) };
}

export function useStockDrafts(initial?: InitialStockDrafts): StockDrafts {
  const [state, setState] = useState<State>(() => initial ?? EMPTY);

  const type = useCallback((typedIdentity: string, next: string, server: string) => {
    setState((current) => {
      const identity = movedIdentity(current, typedIdentity);
      const existing = current.entries[identity];
      if (existing?.unresolved === true) return current;
      const baseline = existing?.baseline ?? server;
      const pending = existing?.pending;
      // Back to where it started and no save is carrying it: nothing is touched, nothing to keep,
      // and the input follows the server from here on (which may have moved meanwhile).
      if (next === baseline && pending === undefined) return forget(current, identity);
      // A changed draft is no longer what the message was about.
      const errors =
        existing !== undefined && existing.draft === next
          ? current.errors
          : omit(current.errors, identity);
      return {
        ...current,
        errors,
        entries: {
          ...current.entries,
          [identity]: { baseline, draft: next, ...(pending === undefined ? {} : { pending }) },
        },
      };
    });
  }, []);

  const begin = useCallback((submitted: ReadonlyMap<string, StockSubmission>) => {
    setState((current) => {
      let entries = current.entries;
      for (const sent of submitted.values()) {
        const entry = entries[sent.identity];
        if (entry === undefined) continue;
        entries = { ...entries, [sent.identity]: { ...entry, pending: sent.text } };
      }
      return entries === current.entries ? current : { ...current, entries };
    });
  }, []);

  const apply = useCallback(
    (
      lines: readonly StockLineResult[],
      submitted: ReadonlyMap<string, StockSubmission>,
      errors: Errors = {},
    ) => {
      setState((current) => {
        let next = current;
        for (const [field, sent] of submitted) {
          const line = lines.find((candidate) => candidate.field === field);
          let identity = sent.identity;
          // The shop had no location and the save registered one: the lone input is now that
          // location's, and what was typed in it (and said about it) goes with it.
          if (identity.endsWith("@") && line !== undefined && line.locationId !== null) {
            const moved = `${identity}${line.locationId}`;
            const carried = next.entries[identity];
            const message = next.errors[identity];
            if (carried !== undefined && next.entries[moved] === undefined) {
              next = {
                entries: { ...omit(next.entries, identity), [moved]: carried },
                errors:
                  message === undefined
                    ? omit(next.errors, identity)
                    : { ...omit(next.errors, identity), [moved]: message },
              };
            }
            identity = moved;
          }
          const entry = next.entries[identity];
          if (entry === undefined) continue;
          // The save has answered: nothing is carried by it any more.
          const {
            pending: _answered,
            unresolved: _unresolved,
            frozenText: _frozenText,
            ...settled
          } = entry;
          // A retry the save never settled (stopped before the stock step, or failed validation
          // first) leaves an earlier unknown outcome exactly as it was: still locked, same text.
          const unsettledRetry =
            entry.unresolved === true && (line === undefined || line.outcome === "notAttempted");
          let kept: StockDraftEntry =
            line?.unresolved === true
              ? { ...settled, unresolved: true, frozenText: sent.text }
              : unsettledRetry
                ? { ...settled, unresolved: true, frozenText: entry.frozenText ?? sent.text }
                : settled;
          let messages = next.errors;
          if (line?.outcome === "saved") {
            // What was submitted is what the server holds now. A draft typed over since is measured
            // against it (and is untouched again if it happens to be that value).
            kept =
              entry.draft === sent.text
                ? { baseline: entry.draft, draft: entry.draft }
                : { baseline: String(line.available ?? line.value), draft: entry.draft };
            messages = omit(messages, identity);
          } else {
            // Only this identity's own answer replaces its message. No line and no field message
            // means the save never attempted it (an unrelated field failed first): the message
            // stays with the draft it is about.
            const message = errors[field];
            if (message !== undefined) messages = { ...messages, [identity]: message };
          }
          next = { entries: { ...next.entries, [identity]: kept }, errors: messages };
          if (kept.draft === kept.baseline && kept.unresolved !== true)
            next = forget(next, identity);
        }
        return next;
      });
    },
    [],
  );

  const prune = useCallback((keep: (identity: string) => boolean) => {
    setState((current) => {
      let next = current;
      for (const identity of Object.keys(current.entries)) {
        if (!keep(identity)) next = forget(next, identity);
      }
      return next;
    });
  }, []);

  return useMemo<StockDrafts>(() => {
    const canonical = (identity: string): string => movedIdentity(state, identity);
    const touchedNow = (asked: string): boolean => {
      const entry = state.entries[canonical(asked)];
      return entry !== undefined && (entry.unresolved === true || entry.draft !== entry.baseline);
    };
    return {
      canonical,
      value: (asked, server) => {
        const entry = state.entries[canonical(asked)];
        return entry?.frozenText ?? entry?.draft ?? server;
      },
      touched: touchedNow,
      locked: (asked) => state.entries[canonical(asked)]?.unresolved === true,
      touchedIdentities: Object.keys(state.entries).filter((identity) => touchedNow(identity)),
      error: (asked) => state.errors[canonical(asked)],
      type,
      begin,
      apply,
      prune,
    };
  }, [state, type, begin, apply, prune]);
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
    const drawn = element.dataset["stockIdentity"];
    if (drawn === undefined) continue;
    // A draft that moved to a registered location is found whether or not that location's own input
    // is on the page yet: the unqualified input posts it, under the draft's current identity.
    const identity = drafts.canonical(drawn);
    if (drafts.touched(identity)) submitted.set(element.name, { identity, text: element.value });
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
