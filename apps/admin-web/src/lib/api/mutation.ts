import { randomUUID } from "node:crypto";
import type { FieldIssue, MutationResult } from "./client";

/** A fresh Idempotency-Key for one user-initiated submit. Server-only (`node:crypto`). */
export function newIdempotencyKey(): string {
  return randomUUID();
}

/** The `formErrors` section of the dictionary — every write form shares the same generic messages. */
export type FormErrorDictionary = {
  readonly unauthorized: string;
  readonly forbidden: string;
  readonly notFound: string;
  readonly conflict: string;
  readonly invalid: string;
  readonly unexpected: string;
  readonly handleTaken: string;
  readonly maybeSaved: string;
};

/**
 * What one posted stock quantity became in a product save (wave 3a-1). A save reports one of these
 * per quantity it was given, so the page can tell a written line from a refused or a skipped one
 * instead of guessing from a single success/error.
 */
export interface StockLineResult {
  /** The input name it was posted under: `available-<locationId>`, `available`, `row-<i>-available`. */
  readonly field: string;
  /** The variant it is for, when known (a row the save is about to create has none until it runs). */
  readonly variantId: string | null;
  /** The variants table's stable row key (`Size=S`); `null` for the single variant's own card. */
  readonly rowKey: string | null;
  /** The location the quantity went (or was meant to go) to; `null` before one is registered. */
  readonly locationId: string | null;
  /** The whole number that was submitted. */
  readonly value: number;
  /** `saved`: the server holds it. `refused`: the write failed. `notAttempted`: an earlier step stopped the save. */
  readonly outcome: "saved" | "refused" | "notAttempted";
  /** The available quantity the server holds for it, when it is known (a saved line). */
  readonly available?: number;
  /** Whether the write may have committed and must be retried with the same request. */
  readonly unresolved?: boolean;
}

/** What a form renders after a submit. `fieldErrors` is keyed by input name. */
export type FormState =
  | { readonly status: "idle" }
  | {
      readonly status: "success";
      /** Destination returned to the hydrated product editor after creation. */
      readonly redirectTo?: string;
      /** A later creation step failed after the product was made. */
      readonly partial?: true;
      /** Per-line outcomes of the stock quantities the save was given, when it was given any. */
      readonly stock?: readonly StockLineResult[];
    }
  | {
      readonly status: "error";
      /** A single sentence to show above the form. */
      readonly message: string;
      /** Per-input messages, keyed by the field name the API reported. */
      readonly fieldErrors: Readonly<Record<string, string>>;
      /** Per-line outcomes of the stock quantities the save was given, when it was given any. */
      readonly stock?: readonly StockLineResult[];
    };

/**
 * A save that changes the live storefront. `liveDelayed` means it was saved but the storefront
 * could not be told to drop its cached copy, so the live store may take up to a minute (its cache
 * TTL) to show it — a soft note, never an error (Ruling 5).
 */
export type LiveSaveState = FormState | { readonly status: "success"; readonly liveDelayed: true };

function fieldErrorsOf(fields: readonly FieldIssue[]): {
  readonly fieldErrors: Record<string, string>;
  readonly topLevelMessages: readonly string[];
} {
  const fieldErrors: Record<string, string> = {};
  const topLevelMessages: string[] = [];
  for (const issue of fields) {
    if (issue.field.length === 0) {
      topLevelMessages.push(issue.message);
    } else {
      fieldErrors[issue.field] = issue.message;
    }
  }
  return { fieldErrors, topLevelMessages };
}

/**
 * Projects a `MutationResult` onto the shape a form renders. Message text is looked up by the
 * caller from its own dictionary — this returns a stable key, not English prose, so both locales
 * stay correct. See `messages/en.ts`'s `formErrors` section.
 */
export function toFormState(result: MutationResult<unknown>, t: FormErrorDictionary): FormState {
  switch (result.outcome) {
    case "ok":
      return { status: "success" };
    case "unauthorized":
      return { status: "error", message: t.unauthorized, fieldErrors: {} };
    case "forbidden":
      return { status: "error", message: t.forbidden, fieldErrors: {} };
    case "not_found":
      return { status: "error", message: t.notFound, fieldErrors: {} };
    case "conflict":
      return { status: "error", message: result.message, fieldErrors: {} };
    case "invalid": {
      const { fieldErrors, topLevelMessages } = fieldErrorsOf(result.fields);
      const message = topLevelMessages.length > 0 ? topLevelMessages.join(" ") : t.invalid;
      return { status: "error", message, fieldErrors };
    }
    case "error":
      return { status: "error", message: t.unexpected, fieldErrors: {} };
  }
}

/** The server's own word that the handle is held: the one refusal that confirms a record. */
export function isTakenHandle(result: MutationResult<unknown>): boolean {
  return result.outcome === "conflict" && /slug already exists/i.test(result.message);
}

/**
 * The answer to creating a record with a handle. A taken handle gets its own sentence: the record
 * may be the one this very form stored before its answer was lost, so staff are sent to the list.
 * A lost answer says so: the same form, sent again unchanged, cannot make a second record.
 */
export function toCreateState(result: MutationResult<unknown>, t: FormErrorDictionary): FormState {
  if (isTakenHandle(result)) {
    return { status: "error", message: t.handleTaken, fieldErrors: { slug: t.handleTaken } };
  }
  if (result.outcome === "error") {
    return { status: "error", message: t.maybeSaved, fieldErrors: {} };
  }
  return toFormState(result, t);
}
