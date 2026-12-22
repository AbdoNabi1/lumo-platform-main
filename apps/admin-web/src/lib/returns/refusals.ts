import type { Dictionary } from "@/messages/en";
import { count, filled, isRecord, listOf, nullable, oneOf, shape, text, type Check } from "./check";
import {
  RETURN_DISPOSITIONS,
  type RestockCandidateDto,
  type ReturnDispositionValue,
} from "./list-dto";

/**
 * Wave 3b-1b-3 — what a refused returns write tells the merchant: one dictionary sentence per refusal code (never the
 * server's own English text), the machine-readable `details` a form can act on, and whether the refusal settles the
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
 * Whether the server's answer settles THIS intent: its own 409/422 does (a committed earlier attempt would have
 * replayed first). A lost race (`CONCURRENCY`), a sign-in, a permission or a 404 says nothing about an earlier
 * attempt, so the pending operation is kept.
 */
export function isDefinitiveRefusal(refusal: WriteRefusalAnswer): boolean {
  if (refusal.outcome === "invalid") return true;
  return refusal.outcome === "conflict" && refusal.code !== "CONCURRENCY";
}
