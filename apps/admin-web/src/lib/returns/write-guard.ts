import { fetchOrder } from "@/lib/api/orders";
import { fetchReturnsByOrder } from "@/lib/api/returns";
import { isIdempotencyKey } from "./check";
import { selectOwnReturn, type ReturnListDto, type ReturnV2Dto } from "./list-dto";
import { acceptFingerprint, type PendingAcceptLine } from "./pending-operation";
import type { RefusalDetails } from "./refusals";
import { RETURNS_UI_VERSION, RETURNS_UI_VERSION_FIELD } from "./ui-version";

/**
 * Wave 3b-1b-3 — what every returns server action checks BEFORE it calls a write route: the form is from the current UI
 * and carries its own key, the server still speaks this version (re-read per action, fail closed), the return belongs to
 * THAT order, and the page was not stale. This is stale-page protection and an ownership check, not authorization: the
 * API still judges every write. Server-only.
 */

/** Keys of `dictionary.returnGuard`: one localized sentence per refusal. */
export type ReturnGuardRefusal =
  | "reloadRequired"
  | "capabilityUnavailable"
  | "updateRequired"
  | "notFound"
  | "unreadable"
  | "staleVersion";

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** The key and order of a current form; `null` for an old page. A key or a version is never made up here. */
export function readPosted(
  formData: FormData,
): { readonly key: string; readonly orderId: string } | null {
  const key = field(formData, "idempotencyKey");
  const orderId = field(formData, "orderId");
  if (field(formData, RETURNS_UI_VERSION_FIELD) !== RETURNS_UI_VERSION) return null;
  if (!isIdempotencyKey(key) || orderId.length === 0) return null;
  return { key, orderId };
}

/** The return a form acts on and the version the page showed it at. */
export function readTarget(
  formData: FormData,
): { readonly returnId: string; readonly expectedVersion: number } | null {
  const returnId = field(formData, "returnId");
  const version = field(formData, "expectedVersion");
  if (returnId.length === 0 || !/^\d{1,9}$/.test(version)) return null;
  return { returnId, expectedVersion: Number(version) };
}

export type ReturnsRead =
  | { readonly ok: true; readonly list: ReturnListDto }
  | {
      readonly ok: false;
      readonly refusal: "capabilityUnavailable" | "updateRequired";
    };

export async function readReturns(orderId: string): Promise<ReturnsRead> {
  try {
    const read = await fetchReturnsByOrder(orderId);
    if (read.outcome === "ok") return { ok: true, list: read.list };
    // A 404 means "old server" only when the order itself is there.
    if (read.outcome === "legacy" && (await fetchOrder(orderId)).outcome === "ok") {
      return { ok: false, refusal: "updateRequired" };
    }
  } catch {
    // fail closed
  }
  return { ok: false, refusal: "capabilityUnavailable" };
}

export type ReturnGuard =
  | { readonly ok: true; readonly list: ReturnListDto; readonly returnRequest: ReturnV2Dto }
  | {
      readonly ok: false;
      readonly refusal: ReturnGuardRefusal;
      readonly details?: RefusalDetails;
      /** With `staleVersion`: the return just read, so its stored facts need no second read. */
      readonly returnRequest?: ReturnV2Dto;
    };

/** An accept resubmitted to learn what happened: the fingerprint the tab stored, and the choices now posted. */
export interface AcceptRetry {
  readonly fingerprint: string;
  readonly lines: readonly PendingAcceptLine[];
}

/**
 * A stale version is refused before the call, with ONE exception: an accept retry whose posted version and choices
 * still match the stored fingerprint, behind a return that has since moved on. It goes out with its ORIGINAL version so
 * the server can replay the stored decision; an edited draft or a rebased version never qualifies.
 */
export async function guardReturnWrite(
  target: {
    readonly orderId: string;
    readonly returnId: string;
    readonly expectedVersion: number;
  },
  retry?: AcceptRetry,
): Promise<ReturnGuard> {
  const read = await readReturns(target.orderId);
  if (!read.ok) return read;
  const own = selectOwnReturn(read.list, target.orderId, target.returnId);
  if (own.status !== "found") {
    const refusal =
      own.status === "unreadable"
        ? "unreadable"
        : own.status === "absent"
          ? "notFound"
          : "capabilityUnavailable";
    return { ok: false, refusal };
  }
  const { returnRequest } = own;
  if (returnRequest.version !== target.expectedVersion) {
    const unchangedRetry =
      retry !== undefined &&
      returnRequest.version > target.expectedVersion &&
      (await acceptFingerprint(target.returnId, target.expectedVersion, retry.lines)) ===
        retry.fingerprint;
    if (!unchangedRetry) {
      return {
        ok: false,
        refusal: "staleVersion",
        returnRequest,
        details: {
          code: "RETURN_STALE",
          currentVersion: returnRequest.version,
          currentStatus: returnRequest.status,
        },
      };
    }
  }
  return { ok: true, list: read.list, returnRequest };
}
