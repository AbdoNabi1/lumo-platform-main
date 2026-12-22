import type { Dictionary } from "@/messages/en";
import { count, filled, isRecord, listOf, nullable, oneOf, shape, text, type Check } from "./check";
import {
  RETURN_DISPOSITIONS,
  type RestockCandidateDto,
  type ReturnDispositionValue,
} from "./list-dto";
import type { ReturnOperation } from "./pending-operation";

/**
 * Wave 3b-1b-3 — what a refused returns write tells the merchant: one dictionary sentence per refusal code (never the
 * server's own English text), the machine-readable `details` a form can act on, and what the refusal does to the
 * pending operation. Client-safe.
 */

type GuardCopy = Dictionary["returnGuard"];

/** The sentence for a known refusal code, else the generic one. An own-property test, never a prototype lookup. */
export function refusalMessage(code: string | undefined, copy: GuardCopy): string {
  return code !== undefined && Object.hasOwn(copy.codes, code)
    ? copy.codes[code as keyof GuardCopy["codes"]]
    : copy.refused;
}

export type RefusalDetails =
  | {
      readonly code: "RETURN_QUANTITY_EXCEEDED";
      readonly lines: readonly {
        readonly orderItemRef: string;
        readonly requested: number;
        readonly available: number;
      }[];
    }
  | {
      readonly code: "RESTOCK_LOCATION_REQUIRED";
      readonly lines: readonly {
        readonly orderItemRef: string;
        readonly candidates: readonly RestockCandidateDto[];
      }[];
    }
  | {
      readonly code: "RETURN_STALE";
      readonly currentVersion: number;
      readonly currentStatus: string;
    }
  | {
      readonly code: "RETURN_DECISION_CONFLICT";
      readonly returnId: string;
      readonly stored:
        | readonly {
            readonly orderItemRef: string;
            readonly disposition: ReturnDispositionValue;
            readonly itemId: string | null;
          }[]
        | null;
    }
  | {
      readonly code: "USE_NAMED_ACTION";
      readonly fromStatus: string;
      readonly toStatus: string;
      readonly action: string;
    }
  | {
      readonly code: "UPDATE_REQUIRED";
      readonly requiredUiVersion: string;
      readonly endpoint: string;
    }
  | { readonly code: "SHIPMENT_STOCK_PENDING"; readonly fulfilmentIds: readonly string[] }
  /** The key already created this OTHER return. */
  | { readonly code: "RETURN_SUBMISSION_CONFLICT"; readonly returnId: string }
  | {
      readonly code: "RETURN_EVIDENCE_MISSING";
      readonly missing: readonly { readonly kind: string; readonly itemRef?: string }[];
    };

const candidate = shape({
  itemId: filled,
  warehouseId: filled,
  warehouseName: nullable(text),
  remaining: count,
});

const DETAILS: ReadonlyMap<string, Check> = new Map<RefusalDetails["code"], Check>([
  [
    "RETURN_QUANTITY_EXCEEDED",
    shape({ lines: listOf(shape({ orderItemRef: filled, requested: count, available: count })) }),
  ],
  [
    "RESTOCK_LOCATION_REQUIRED",
    shape({ lines: listOf(shape({ orderItemRef: filled, candidates: listOf(candidate) })) }),
  ],
  ["RETURN_STALE", shape({ currentVersion: count, currentStatus: filled })],
  [
    "RETURN_DECISION_CONFLICT",
    shape({
      returnId: filled,
      stored: nullable(
        listOf(
          shape({
            orderItemRef: filled,
            disposition: oneOf(...RETURN_DISPOSITIONS),
            itemId: nullable(filled),
          }),
        ),
      ),
    }),
  ],
  ["USE_NAMED_ACTION", shape({ fromStatus: filled, toStatus: filled, action: filled })],
  ["UPDATE_REQUIRED", shape({ requiredUiVersion: filled, endpoint: filled })],
  ["SHIPMENT_STOCK_PENDING", shape({ fulfilmentIds: listOf(filled) })],
  ["RETURN_SUBMISSION_CONFLICT", shape({ returnId: filled })],
  [
    "RETURN_EVIDENCE_MISSING",
    shape({
      missing: listOf(
        (value) =>
          isRecord(value) &&
          text(value["kind"]) &&
          (value["itemRef"] === undefined || text(value["itemRef"])),
      ),
    }),
  ],
]);

/** The `details` of a refusal when they are what this code promises; otherwise nothing. */
export function parseRefusalDetails(
  code: string | undefined,
  details: unknown,
): RefusalDetails | undefined {
  const check = code === undefined ? undefined : DETAILS.get(code);
  if (check === undefined || !isRecord(details) || !check(details)) return undefined;
  return { ...details, code } as RefusalDetails;
}

export type WriteRefusalAnswer =
  | { readonly outcome: "unauthorized" | "forbidden" | "not_found" }
  | {
      readonly outcome: "conflict" | "invalid";
      readonly message: string;
      readonly fields?: readonly { readonly field: string; readonly message: string }[];
      readonly code?: string;
      readonly details?: unknown;
    };

/**
 * What an answer does to the pending operation that carried it.
 * - `clear`: judged after the server's replay check, so an earlier attempt with the same key committed nothing;
 * - `clear_if_new`: can be answered BEFORE that check, so it settles only the submit that created the record;
 * - `keep`: says nothing about an earlier attempt.
 */
export type PendingSettlement = "keep" | "clear" | "clear_if_new";

/**
 * The codes each operation is refused with AFTER its replay check. Read off the use cases
 * (`services/returns/src/application`): create looks the key up before eligibility and capacity; accept answers a stored
 * decision before anything else; receipt, inspection and rejection test for a replay before the version; decision, RMA
 * and close replay from the transport cache. A code that is not listed keeps the key.
 */
const SETTLES_AFTER_REPLAY: Readonly<Record<ReturnOperation, readonly string[]>> = {
  create: ["RETURN_QUANTITY_EXCEEDED", "RETURN_ORDER_NOT_SHIPPED", "RETURN_REVIEW_REQUIRED"],
  "accept-decision": [
    "RETURN_DECISION_CONFLICT",
    "RETURN_STALE",
    "BUSINESS_RULE",
    "RETURN_REVIEW_REQUIRED",
    "RETURN_EVIDENCE_MISSING",
    "RESTOCK_LOCATION_REQUIRED",
    "RESTOCK_REVIEW_REQUIRED",
    "RESTOCK_UNAVAILABLE",
    "SHIPMENT_STOCK_PENDING",
  ],
  decision: ["BUSINESS_RULE"],
  rma: ["BUSINESS_RULE"],
  "mark-received": ["BUSINESS_RULE", "RETURN_STALE"],
  inspection: [
    "BUSINESS_RULE",
    "RETURN_STALE",
    "RETURN_INSPECTION_CONFLICT",
    "RETURN_REVIEW_REQUIRED",
  ],
  "reject-items": ["BUSINESS_RULE", "RETURN_STALE"],
  close: ["BUSINESS_RULE", "USE_NAMED_ACTION"],
  resolution: ["BUSINESS_RULE"],
};

/** Refusals of the request itself, which the server can raise before it looks for an earlier attempt. */
function precedesReplay(operation: ReturnOperation, code: string): boolean {
  return code === "VALIDATION" || (operation === "create" && code === "RETURN_LINE_INVALID");
}

export function settlementOf(
  operation: ReturnOperation,
  refusal: WriteRefusalAnswer,
): PendingSettlement {
  if (refusal.outcome !== "conflict" && refusal.outcome !== "invalid") return "keep";
  const { code } = refusal;
  if (code === undefined) return "keep";
  if (precedesReplay(operation, code)) return "clear_if_new";
  return SETTLES_AFTER_REPLAY[operation].includes(code) ? "clear" : "keep";
}
