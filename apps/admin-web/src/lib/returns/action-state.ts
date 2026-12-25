import type { ResolutionOutcomeValue } from "./list-dto";
import type { PendingSettlement, RefusalDetails } from "./refusals";
import type { AcceptAnswerLine } from "./write-proof";

/** Wave 3b-1b-3 — what a returns server action answers its form. Client-safe types only. */

export type ReturnActionResult =
  | { readonly operation: "create"; readonly returnId: string; readonly replay: boolean }
  | {
      readonly operation: "accept-decision";
      readonly returnId: string;
      readonly status: string;
      readonly replay: boolean;
      /** What the server did, line by line. */
      readonly lines: readonly AcceptAnswerLine[];
    }
  | {
      /** A recorded DECISION: never proof that money moved. */
      readonly operation: "resolution";
      readonly returnId: string;
      readonly outcome: ResolutionOutcomeValue;
      readonly amountMinor: number | null;
      readonly currency: string | null;
    }
  | {
      readonly operation:
        | "decision"
        | "rma"
        | "mark-received"
        | "inspection"
        | "reject-items"
        | "close"
        | "finish-refund"
        | "close-without-refund";
      readonly returnId: string;
    };

export type ReturnActionErrorKind =
  /** A field of the form is wrong; nothing was sent. */
  | "input"
  /** The form carries no current version/key: an old page. Nothing was sent. */
  | "reload"
  /** The guard refused before the call (capability, ownership, stale version). */
  | "blocked"
  | "refused"
  /** The write may or may not have happened. */
  | "unknown"
  /** A refund decision may be recorded; the money must be checked in Payments. */
  | "check_payments";

export type ReturnActionState =
  | { readonly status: "idle" }
  | { readonly status: "success"; readonly result?: ReturnActionResult }
  | {
      readonly status: "error";
      readonly message: string;
      readonly fieldErrors: Readonly<Record<string, string>>;
      readonly kind: ReturnActionErrorKind;
      /** Whether the request reached the write route. */
      readonly sent: boolean;
      /** What the pending operation may do with this answer: see `settlementOf`. */
      readonly pending: PendingSettlement;
      /** A 401, 403, 404 or concurrency refusal: says nothing about any attempt. Only chooses the wording. */
      readonly plain?: true;
      /** Nothing left because another account, or none, is signed in: what this press took up is put back. */
      readonly notThisAccount?: true;
      readonly code?: string;
      readonly details?: RefusalDetails;
      /** With `check_payments`: the stored decision, when it could be read. */
      readonly decision?: {
        readonly outcome: ResolutionOutcomeValue;
        readonly amountMinor: number | null;
        readonly currency: string | null;
      };
    };
