import { canonicalRef } from "@/lib/returns/check";
import { isReturnListDto, type ReturnListDto } from "@/lib/returns/list-dto";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";

import {
  acceptAnswer,
  createAnswer,
  inspectionAnswer,
  markReceivedAnswer,
  rejectAnswer,
  statusAnswer,
  type AcceptAnswer,
  type CreateAnswer,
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
      return canonicalRef(result.data.orderRef) === canonicalRef(orderId)
        ? { outcome: "ok", list: result.data }
        : { outcome: "error", message: "Admin API answered for another order" };
  }
}

/**
 * T5.3 — the 8 return write routes below (`returns-routes.ts`). None of their handlers map the
 * response through a DTO (each one is a plain `return admin.returns.<x>(...)` — see that file's
 * own doc comment on `toReturnDetailDto` being used only by `getByOrder`), so exactly like
 * `orders.ts`'s 5 non-DTO write functions, every one of these reads nothing off the response body
 * — `isUnknown` only checks the call succeeded. Callers `revalidatePath` the returns detail page
 * afterwards, which re-fetches the real, DTO-mapped state via `fetchReturnByOrder`.
 */
function isUnknown(_value: unknown): _value is unknown {
  return true;
}

function returnPath(returnId: string, suffix: string): string {
  return `/api/v1/returns/${encodeURIComponent(returnId)}${suffix}`;
}

export interface CreateReturnItemInput {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote?: string;
}

export interface CreateReturnInput {
  readonly orderRef: string;
  readonly items: readonly CreateReturnItemInput[];
}

/**
 * Opens a return request for an order's items (`POST /returns`, `idempotent: true`,
 * `returns:create`). The created return is keyed by `orderRef`, not returned here — the caller
 * re-fetches it via `fetchReturnByOrder`, same as every other write below.
 */
export function createReturn(
  input: CreateReturnInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/returns",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

/** Approves or rejects a return request (`POST /returns/:returnId/decision`, `idempotent: true`, `returns:decision`). */
export function decideReturn(
  returnId: string,
  approved: boolean,
  note: string | undefined,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/decision"),
    { method: "POST", body: { approved, note }, idempotencyKey },
    isUnknown,
  );
}

/** Generates the RMA number for an approved return (`POST /returns/:returnId/rma`, `idempotent: true`, `returns:rma`). */
export function generateReturnRma(
  returnId: string,
  rmaNumber: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/rma"),
    { method: "POST", body: { rmaNumber }, idempotencyKey },
    isUnknown,
  );
}

/**
 * Records the returned package's receipt (`POST /returns/:returnId/receive`, `idempotent: false`,
 * `returns:receive`). `mutateAdminApi` always sends the `Idempotency-Key` header when a key is
 * passed, regardless of the route's own `idempotent` flag (see `lib/api/client.ts`) — the caller
 * still mints exactly one key per submit per this app's own rule; the backend simply won't dedupe
 * replays by it for this route (it is itself replay-safe against Shipping's own callback id).
 */
export function receiveReturnPackage(
  returnId: string,
  source: string,
  callbackId: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/receive"),
    { method: "POST", body: { source, callbackId }, idempotencyKey },
    isUnknown,
  );
}

/**
 * Records one item's inspection result (`POST /returns/:returnId/inspection`, `idempotent: false`,
 * `returns:inspection`) — one call per item, per the route's own summary. Same `Idempotency-Key`
 * note as `receiveReturnPackage` above.
 */
export function recordReturnInspection(
  returnId: string,
  itemRef: string,
  passed: boolean,
  note: string | undefined,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/inspection"),
    { method: "POST", body: { itemRef, passed, note }, idempotencyKey },
    isUnknown,
  );
}

export interface AcceptReturnItemInput {
  readonly orderItemRef: string;
  readonly disposition: string;
}

/** Accepts inspected items with their dispositions (`POST /returns/:returnId/accept`, `idempotent: true`, `returns:accept`). */
export function acceptReturnItems(
  returnId: string,
  items: readonly AcceptReturnItemInput[],
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/accept"),
    { method: "POST", body: { items }, idempotencyKey },
    isUnknown,
  );
}

/**
 * Advances a return request to any status its current status's transition table allows (`POST
 * /returns/:returnId/transitions`, `idempotent: true`, `returns:advance`) — the fallback for the
 * transitions with no dedicated action (`lib/return-lifecycle.ts`'s `hasDedicatedActionFrom`).
 */
export function advanceReturn(
  returnId: string,
  toStatus: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/transitions"),
    { method: "POST", body: { toStatus }, idempotencyKey },
    isUnknown,
  );
}

export type ReturnResolutionOutcome = "refund" | "replacement" | "repair";

/** Decides the resolution for accepted items (`POST /returns/:returnId/resolution`, `idempotent: true`, `returns:resolution`). */
export function resolveReturn(
  returnId: string,
  outcome: ReturnResolutionOutcome,
  amountMinor: number | undefined,
  currency: string | undefined,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    returnPath(returnId, "/resolution"),
    { method: "POST", body: { outcome, amountMinor, currency }, idempotencyKey },
    isUnknown,
  );
}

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
): Promise<ReturnWriteResult<T>> {
  const result = await mutateAdminApi(
    `/api/v1${path}`,
    { method: "POST", body, idempotencyKey },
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
    readonly items: readonly (SubmittedCreateLine & { readonly productRef?: string })[];
  },
  key: string,
): Promise<ReturnWriteResult<CreateAnswer>> {
  return proven("/returns", input, key, createAnswer);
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

/** The generic transition may only close a return. */
export function submitClose(
  returnId: string,
  key: string,
): Promise<ReturnWriteResult<StatusAnswer>> {
  const proof = statusAnswer(returnId, "closed");
  return proven(writePath(returnId, "/transitions"), { toStatus: "closed" }, key, proof);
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
  return proven(writePath(returnId, "/resolution"), input, key, proof);
}
