import { isIdempotencyKey } from "@/lib/returns/check";
import { isReturnListDto, type ReturnListDto, sameOrderRef } from "@/lib/returns/list-dto";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";
import { PROVIDER_TIMEOUT_MS } from "./provider-timeout";

import {
  acceptAnswer,
  createAnswer,
  finishRefundAnswer,
  inspectionAnswer,
  markReceivedAnswer,
  rejectAnswer,
  statusAnswer,
  type AcceptAnswer,
  type CreateAnswer,
  type FinishRefundAnswer,
  type InspectionAnswer,
  type MarkReceivedAnswer,
  type StatusAnswer,
  type SubmittedAcceptLine,
  type SubmittedCreateLine,
  type VersionedAnswer,
} from "@/lib/returns/write-proof";
export type { ReturnListDto, ReturnV2Dto } from "@/lib/returns/list-dto";

export interface ReturnItemDto {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote: string | null;
  readonly disposition: string | null;
}

export interface ReturnDetailDto {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly items: readonly ReturnItemDto[];
  readonly rmaNumber: string | null;
  readonly approved: boolean | null;
  readonly approvalNote: string | null;
  readonly refundOutcome: string | null;
  readonly refundAmountMinor: number | null;
  readonly refundCurrency: string | null;
}

function isReturnDetailDto(value: unknown): value is ReturnDetailDto {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    Array.isArray((value as { items?: unknown }).items)
  );
}

export type FetchReturnResult =
  | { readonly outcome: "ok"; readonly returnRequest: ReturnDetailDto }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "error"; readonly message: string };

/** Fetches the return request opened for an order, if any (Order Detail screen's Returns panel). */
export async function fetchReturnByOrder(orderId: string): Promise<FetchReturnResult> {
  const result = await getAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/return`,
    isReturnDetailDto,
  );
  if (result.outcome === "ok") {
    return { outcome: "ok", returnRequest: result.data };
  }
  if (result.outcome === "error") {
    return { outcome: "error", message: result.message };
  }
  return result;
}

export type FetchReturnsResult =
  | { readonly outcome: "ok"; readonly list: ReturnListDto }
  /** The plural route does not exist on this server: the old, read-only world. */
  | { readonly outcome: "legacy" }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error"; readonly message: string };

/**
 * Every return of an order (`GET /orders/:orderId/returns`), strictly validated: a malformed, other-version or
 * other-order 2xx is `error`, never an empty list. Call it only AFTER the order itself was read: a 404 is then the
 * missing route of an older API (`legacy`), not a missing order.
 */
export async function fetchReturnsByOrder(orderId: string): Promise<FetchReturnsResult> {
  let result;
  try {
    result = await getAdminApi(
      `/api/v1/orders/${encodeURIComponent(orderId)}/returns`,
      isReturnListDto,
    );
  } catch {
    // a 2xx that is not JSON
    return { outcome: "error", message: "Admin API returned an unexpected response shape" };
  }
  switch (result.outcome) {
    case "not_found":
      return { outcome: "legacy" };
    case "unauthorized":
      return { outcome: "unauthorized" };
    case "error":
      return { outcome: "error", message: result.message };
    case "ok":
      return sameOrderRef(result.data.orderRef, orderId)
        ? { outcome: "ok", list: result.data }
        : { outcome: "error", message: "Admin API answered for another order" };
  }
}

export type ReturnResolutionOutcome = "refund" | "replacement" | "repair";

/* ------------------------------------------------------------------------------------------------
 * Wave 3b-1b-3 — the PROVEN writes. `ok` only when the 2xx says what `lib/returns/write-proof.ts`
 * requires; a lost reply, a server failure, an unproven body or a key still in flight is `unknown`
 * (the write may or may not have happened). Every other refusal keeps its code and details.
 * ---------------------------------------------------------------------------------------------- */

export type ReturnWriteResult<T> =
  | { readonly outcome: "ok"; readonly data: T }
  | { readonly outcome: "unknown" }
  | Exclude<MutationResult<T>, { readonly outcome: "ok" } | { readonly outcome: "error" }>;

async function proven<T>(
  path: string,
  body: unknown,
  idempotencyKey: string,
  isProof: (value: unknown) => value is T,
  timeoutMs?: number,
): Promise<ReturnWriteResult<T>> {
  // a header would trim or drop a malformed key, and the API reads an empty one as "no key": refuse to send
  if (!isIdempotencyKey(idempotencyKey)) {
    return { outcome: "invalid", message: "Unusable idempotency key", fields: [] };
  }
  const result = await mutateAdminApi(
    `/api/v1${path}`,
    { method: "POST", body, idempotencyKey, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    isProof,
  );
  if (result.outcome === "error") return { outcome: "unknown" };
  // `packages/http` answers this while an earlier request with the same key is still running.
  if (
    result.outcome === "conflict" &&
    result.code === "CONFLICT" &&
    /in flight/i.test(result.message)
  )
    return { outcome: "unknown" };
  return result;
}

function writePath(returnId: string, suffix: string): string {
  return `/returns/${encodeURIComponent(returnId)}${suffix}`;
}

export function submitCreateReturn(
  input: {
    readonly orderRef: string;
    readonly items: readonly SubmittedCreateLine[];
  },
  key: string,
): Promise<ReturnWriteResult<CreateAnswer>> {
  // never a product: the server takes it from the order line, and a wrong one is refused before the replay answer
  const items = input.items.map(({ orderItemRef, quantity, reasonCode, reasonNote }) => ({
    orderItemRef,
    quantity,
    reasonCode,
    ...(reasonNote === undefined ? {} : { reasonNote }),
  }));
  return proven("/returns", { orderRef: input.orderRef, items }, key, createAnswer);
}

export function submitDecision(
  returnId: string,
  input: { readonly approved: boolean; readonly note?: string },
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const status = input.approved ? "approved" : "rejected";
  return proven(writePath(returnId, "/decision"), input, key, statusAnswer(returnId, status));
}

export function submitRma(
  returnId: string,
  rmaNumber: string,
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const proof = statusAnswer(returnId, "rma_generated");
  return proven(writePath(returnId, "/rma"), { rmaNumber }, key, proof);
}

export function submitMarkReceived(
  returnId: string,
  input: { readonly note?: string; readonly expectedVersion: number },
  key: string,
): Promise<ReturnWriteResult<MarkReceivedAnswer>> {
  return proven(writePath(returnId, "/mark-received"), input, key, markReceivedAnswer(returnId));
}

export function submitInspection(
  returnId: string,
  input: {
    readonly itemRef: string;
    readonly passed: boolean;
    readonly confirmedQuantity: number;
    readonly note?: string;
    readonly expectedVersion: number;
  },
  key: string,
): Promise<ReturnWriteResult<InspectionAnswer>> {
  return proven(writePath(returnId, "/inspection"), input, key, inspectionAnswer(returnId));
}

export function submitRejectItems(
  returnId: string,
  input: { readonly note?: string; readonly expectedVersion: number },
  key: string,
): Promise<ReturnWriteResult<VersionedAnswer>> {
  return proven(writePath(returnId, "/reject-items"), input, key, rejectAnswer(returnId));
}

export function submitAcceptDecision(
  returnId: string,
  input: { readonly lines: readonly SubmittedAcceptLine[]; readonly expectedVersion: number },
  key: string,
): Promise<ReturnWriteResult<AcceptAnswer>> {
  const items = input.lines.map((line) => ({
    orderItemRef: line.orderItemRef,
    disposition: line.disposition,
    ...(line.itemId === null ? {} : { itemId: line.itemId }),
  }));
  return proven(
    writePath(returnId, "/accept-decision"),
    { items, expectedVersion: input.expectedVersion },
    key,
    acceptAnswer(returnId, input.lines),
  );
}

/** The generic transition may only close a return. It asks Payments first when a refund was decided. */
export function submitClose(
  returnId: string,
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const proof = statusAnswer(returnId, "closed");
  const body = { toStatus: "closed" };
  return proven(writePath(returnId, "/transitions"), body, key, proof, PROVIDER_TIMEOUT_MS);
}

/** Closes a return although its decided refund was never paid (`payments:refund` too); the reason is kept. */
export function submitCloseWithoutRefund(
  returnId: string,
  note: string,
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const proof = statusAnswer(returnId, "closed");
  const body = { toStatus: "closed", withoutRefund: true, note };
  return proven(writePath(returnId, "/transitions"), body, key, proof, PROVIDER_TIMEOUT_MS);
}

/**
 * Sends a decided refund that was never paid, for the decided amount. `previousNotPaid` is staff's word that an earlier
 * failure really paid nothing; the API asks for it (`RETURN_REFUND_UNPROVEN`) only when that is not proven.
 */
export function finishReturnRefund(
  returnId: string,
  previousNotPaid: string | undefined,
  key: string,
): Promise<ReturnWriteResult<FinishRefundAnswer>> {
  const body =
    previousNotPaid === undefined ? {} : { previousNotPaid: true, note: previousNotPaid };
  const proof = finishRefundAnswer(returnId);
  return proven(writePath(returnId, "/refund/finish"), body, key, proof, PROVIDER_TIMEOUT_MS);
}

export function submitResolution(
  returnId: string,
  input: {
    readonly outcome: ReturnResolutionOutcome;
    readonly amountMinor?: number;
    readonly currency?: string;
  },
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const proof = statusAnswer(returnId, `${input.outcome}_requested`);
  return proven(writePath(returnId, "/resolution"), input, key, proof, PROVIDER_TIMEOUT_MS);
}
