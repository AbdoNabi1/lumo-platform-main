"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  finishReturnRefund,
  submitAcceptDecision,
  submitClose,
  submitCloseWithoutRefund,
  submitCreateReturn,
  submitDecision,
  submitInspection,
  submitMarkReceived,
  submitRejectItems,
  submitResolution,
  submitRma,
  type ReturnWriteResult,
} from "@/lib/api/returns";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { accountRefusal } from "@/lib/returns/account-guard";
import type { ReturnActionResult, ReturnActionState } from "@/lib/returns/action-state";
import { canonicalRef } from "@/lib/returns/check";
import {
  RESOLUTION_OUTCOMES,
  RETURN_DISPOSITIONS,
  selectOwnReturn,
  type ResolutionOutcomeValue,
  type ReturnDispositionValue,
  type ReturnV2Dto,
} from "@/lib/returns/list-dto";
import {
  PENDING_REUSED_FIELD,
  type PendingAcceptLine,
  type ReturnOperation,
} from "@/lib/returns/pending-operation";
import { isFinalAcceptConflict, unconfirmedMessage } from "@/lib/returns/open-attempt";
import { parseRefusalDetails, refusalMessage, settlementOf } from "@/lib/returns/refusals";
import {
  guardReturnWrite,
  readPosted,
  readReturns,
  readTarget,
  type AcceptRetry,
  type ReturnGuard,
} from "@/lib/returns/write-guard";
import { createdReturnMatches, type SubmittedCreateLine } from "@/lib/returns/write-proof";
import { wholeNumber } from "@/lib/returns/whole-number";
import type { Dictionary } from "@/messages/en";

/**
 * Wave 3b-1b-3 — the returns screen's write actions. Every one of them: parse the form -> guard (the plural read is
 * re-read and the return must belong to THAT order, at the version the page showed) -> call with the POSTED
 * idempotency key -> accept only a proven answer. A form without the current UI version, key or target is an old page:
 * it gets a "reload" answer and nothing is called; a key or version is never made up here. Every call that reached the
 * API revalidates the order, returns and stock views, whatever the answer was.
 */

type ErrorState = Extract<ReturnActionState, { readonly status: "error" }>;
type FieldErrors = Readonly<Record<string, string>>;
type Failure = Exclude<ReturnWriteResult<unknown>, { readonly outcome: "ok" }>;

function stringField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function optionalNote(formData: FormData): { readonly note?: string } {
  const note = stringField(formData, "note").trim();
  return note.length > 0 ? { note } : {};
}

async function dictionary(): Promise<Dictionary> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  return dictionaryFor(locale);
}

/** The order, its returns screen, and every view of the stock a return can put back. */
function revalidateReturnsScreens(orderId: string): void {
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(`/orders/${orderId}/returns`);
  revalidatePath("/inventory");
  revalidatePath("/products");
  revalidatePath("/products/[productId]", "page");
}

function reloadState(t: Dictionary): ErrorState {
  return {
    status: "error",
    message: t.returnGuard.reloadRequired,
    fieldErrors: {},
    kind: "reload",
    sent: false,
    pending: "keep",
  };
}

function inputState(t: Dictionary, fields: readonly string[]): ErrorState {
  return {
    status: "error",
    message: t.formErrors.invalid,
    fieldErrors: Object.fromEntries(fields.map((field) => [field, t.formErrors.invalid])),
    kind: "input",
    sent: false,
    pending: "keep",
  };
}

function guardState(guard: Extract<ReturnGuard, { ok: false }>, t: Dictionary): ErrorState {
  return {
    status: "error",
    message: t.returnGuard[guard.refusal],
    fieldErrors: {},
    kind: "blocked",
    sent: false,
    pending: "keep",
    ...(guard.details === undefined ? {} : { code: guard.details.code, details: guard.details }),
  };
}

function unknownState(t: Dictionary): ErrorState {
  return {
    status: "error",
    message: t.returnGuard.unknownResult,
    fieldErrors: {},
    kind: "unknown",
    sent: true,
    pending: "keep",
  };
}

/** The one server field each of these forms can highlight; the other forms highlight none. */
const MARKABLE: Partial<Record<ReturnOperation, string>> = {
  resolution: "amountMinor",
  rma: "rmaNumber",
};

/** What an answer that is not a proven success shows: our sentence for the code, never the server's text. */
function failureState(failure: Failure, t: Dictionary, operation: ReturnOperation): ErrorState {
  if (failure.outcome === "unknown") return unknownState(t);
  const refused = {
    status: "error",
    fieldErrors: {} as FieldErrors,
    kind: "refused",
    sent: true,
    pending: settlementOf(operation, failure),
  } as const;
  switch (failure.outcome) {
    case "unauthorized":
      return { ...refused, message: t.formErrors.unauthorized, plain: true };
    case "forbidden":
      return { ...refused, message: t.formErrors.forbidden, plain: true };
    case "not_found":
      return { ...refused, message: t.returnGuard.notFound, plain: true };
    case "conflict":
    case "invalid": {
      const { code } = failure;
      const details = parseRefusalDetails(code, failure.details);
      const fields = failure.outcome === "invalid" ? failure.fields : [];
      const known = code !== undefined && Object.hasOwn(t.returnGuard.codes, code);
      // "the highlighted fields" is said only where a form can highlight one of them
      const marked = fields.some((f) => f.field === MARKABLE[operation]);
      return {
        ...refused,
        message:
          !known && marked && failure.outcome === "invalid"
            ? t.formErrors.invalid
            : refusalMessage(code, t.returnGuard),
        fieldErrors: Object.fromEntries(
          fields.filter((f) => f.field !== "").map((f) => [f.field, t.formErrors.invalid]),
        ),
        ...(code === undefined ? {} : { code }),
        ...(details === undefined ? {} : { details }),
        ...(failure.outcome === "conflict" && code === "CONCURRENCY" ? { plain: true } : {}),
      };
    }
  }
}

/** Runs one write: a throw is an unknown result, and the screens are revalidated either way. */
async function reach<T>(
  orderId: string,
  call: () => Promise<ReturnWriteResult<T>>,
): Promise<ReturnWriteResult<T>> {
  let result: ReturnWriteResult<T>;
  try {
    result = await call();
  } catch {
    result = { outcome: "unknown" };
  }
  revalidateReturnsScreens(orderId);
  return result;
}

interface TargetContext {
  readonly t: Dictionary;
  readonly key: string;
  readonly orderId: string;
  readonly returnId: string;
  readonly expectedVersion: number;
}

/** The posted key, order, return and version of a current form; else the `reload` answer. */
async function targeted(formData: FormData): Promise<TargetContext | ErrorState> {
  const t = await dictionary();
  const posted = readPosted(formData);
  const target = readTarget(formData);
  if (posted === null || target === null) return reloadState(t);
  return { t, ...posted, ...target };
}

function isError(value: TargetContext | ErrorState): value is ErrorState {
  return "status" in value;
}

/** Guard, one call with the posted key, proven success or an honest failure. */
async function write<T>(
  context: TargetContext,
  operation: ReturnOperation,
  call: (returnRequest: ReturnV2Dto) => Promise<ReturnWriteResult<T>>,
  success: (data: T, returnId: string) => ReturnActionResult,
): Promise<ReturnActionState> {
  const guard = await guardReturnWrite(context);
  if (!guard.ok) return guardState(guard, context.t);
  const result = await reach(context.orderId, () => call(guard.returnRequest));
  return result.outcome === "ok"
    ? { status: "success", result: success(result.data, guard.returnRequest.id) }
    : failureState(result, context.t, operation);
}

/**
 * A key that was used before may belong to a call that changed something, whatever this submit was answered: the message
 * then keeps the reason, drops any "nothing was changed" and says the earlier attempt is not confirmed. A check-Payments
 * answer already says exactly what is in doubt.
 */
async function asTold(
  operation: ReturnOperation,
  formData: FormData,
  state: ReturnActionState,
): Promise<ReturnActionState> {
  if (state.status !== "error" || state.kind === "check_payments" || isFinalAcceptConflict(state))
    return state;
  if (stringField(formData, PENDING_REUSED_FIELD) !== "true") return state;
  const t = await dictionary();
  return { ...state, message: unconfirmedMessage(operation, state.message, t.returnGuard) };
}

/** Every action answers through here: the account first, before its own reads and writes, then the reused-key wording. */
async function answer(
  operation: ReturnOperation,
  formData: FormData,
  run: () => Promise<ReturnActionState>,
): Promise<ReturnActionState> {
  const t = await dictionary();
  const refusal = await accountRefusal(formData, t);
  return asTold(
    operation,
    formData,
    refusal === "unnamed" ? reloadState(t) : (refusal ?? (await run())),
  );
}

/** Opens a return: see {@link openReturn}. */
export async function createReturnAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("create", formData, async () => openReturn(formData, await dictionary()));
}

/**
 * Opens a return. Capacity is NOT judged here: a retry of a lost create must reach the server with its original key
 * even when nothing is left to return, because the server replays before it checks. The new id counts only once the
 * refreshed list shows that return on this order with the same lines.
 */
async function openReturn(formData: FormData, t: Dictionary): Promise<ReturnActionState> {
  const posted = readPosted(formData);
  if (posted === null) return reloadState(t);
  const { orderId, key } = posted;

  const refs = formData
    .getAll("includeItem")
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (refs.length === 0) return inputState(t, ["items"]);
  const items: SubmittedCreateLine[] = [];
  const wrong: string[] = [];
  for (const orderItemRef of refs) {
    const quantity = wholeNumber(stringField(formData, `quantity_${orderItemRef}`));
    const reasonCode = stringField(formData, `reasonCode_${orderItemRef}`).trim();
    const reasonNote = stringField(formData, `reasonNote_${orderItemRef}`);
    if (quantity === null) wrong.push(`quantity_${orderItemRef}`);
    if (reasonCode === "") wrong.push(`reasonCode_${orderItemRef}`);
    items.push({
      orderItemRef,
      quantity: quantity ?? 0,
      reasonCode,
      ...(reasonNote === "" ? {} : { reasonNote }),
    });
  }
  if (wrong.length > 0) return inputState(t, wrong);

  const capability = await readReturns(orderId);
  if (!capability.ok) return guardState({ ok: false, refusal: capability.refusal }, t);

  const result = await reach(orderId, () => submitCreateReturn({ orderRef: orderId, items }, key));
  if (result.outcome !== "ok") return failureState(result, t, "create");
  const { returnId, replay } = result.data;
  const after = await readReturns(orderId);
  if (!after.ok || !createdReturnMatches(after.list, orderId, returnId, items))
    return unknownState(t);
  return { status: "success", result: { operation: "create", returnId, replay } };
}

/** Approves or rejects the return. */
export async function decideReturnAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("decision", formData, () => decide(formData));
}

async function decide(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const approved = stringField(formData, "approved");
  if (approved !== "true" && approved !== "false") return inputState(context.t, ["approved"]);
  const input = { approved: approved === "true", ...optionalNote(formData) };
  return write(
    context,
    "decision",
    (r) => submitDecision(r.id, input, context.key),
    (_data, returnId) => ({ operation: "decision", returnId }),
  );
}

export async function generateRmaAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("rma", formData, () => issueRma(formData));
}

async function issueRma(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const rmaNumber = stringField(formData, "rmaNumber").trim();
  if (rmaNumber === "") return inputState(context.t, ["rmaNumber"]);
  return write(
    context,
    "rma",
    (r) => submitRma(r.id, rmaNumber, context.key),
    (_data, returnId) => ({ operation: "rma", returnId }),
  );
}

/** Staff attest that the package arrived (also the re-attestation of an unverified legacy receipt). */
export async function markReceivedAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("mark-received", formData, () => receive(formData));
}

async function receive(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const input = { ...optionalNote(formData), expectedVersion: context.expectedVersion };
  return write(
    context,
    "mark-received",
    (r) => submitMarkReceived(r.id, input, context.key),
    (_data, returnId) => ({ operation: "mark-received", returnId }),
  );
}

/** One line's inspection with the full quantity the inspector confirmed. */
export async function recordInspectionAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("inspection", formData, () => inspect(formData));
}

async function inspect(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const itemRef = stringField(formData, "itemRef");
  const passed = stringField(formData, "passed");
  const confirmedQuantity = wholeNumber(stringField(formData, "confirmedQuantity"));
  const wrong = [
    ...(itemRef === "" ? ["itemRef"] : []),
    ...(passed === "true" || passed === "false" ? [] : ["passed"]),
    ...(confirmedQuantity === null ? ["confirmedQuantity"] : []),
  ];
  if (wrong.length > 0 || confirmedQuantity === null) return inputState(context.t, wrong);
  const input = {
    itemRef,
    passed: passed === "true",
    confirmedQuantity,
    ...optionalNote(formData),
    expectedVersion: context.expectedVersion,
  };
  return write(
    context,
    "inspection",
    (r) => submitInspection(r.id, input, context.key),
    (_data, returnId) => ({ operation: "inspection", returnId }),
  );
}

export async function rejectItemsAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("reject-items", formData, () => rejectInspected(formData));
}

async function rejectInspected(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const input = { ...optionalNote(formData), expectedVersion: context.expectedVersion };
  return write(
    context,
    "reject-items",
    (r) => submitRejectItems(r.id, input, context.key),
    (_data, returnId) => ({ operation: "reject-items", returnId }),
  );
}

/** `lineRef` (one per line) with its `disposition_<ref>` and, when a row was confirmed, `itemId_<ref>`. */
function parseAcceptLines(
  formData: FormData,
  refs: readonly string[],
): { readonly lines: PendingAcceptLine[]; readonly wrong: string[] } {
  const lines: PendingAcceptLine[] = [];
  const wrong: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    const chosen = stringField(formData, `disposition_${ref}`);
    const disposition = (RETURN_DISPOSITIONS as readonly string[]).includes(chosen)
      ? (chosen as ReturnDispositionValue)
      : null;
    if (disposition === null || seen.has(canonicalRef(ref))) {
      wrong.push(`disposition_${ref}`);
      continue;
    }
    seen.add(canonicalRef(ref));
    const itemId = stringField(formData, `itemId_${ref}`);
    lines.push({ ref, disposition, itemId: itemId === "" ? null : itemId });
  }
  return { lines, wrong };
}

/**
 * The accept decision. `reconcileFingerprint` marks the resubmission of an accept whose answer was lost: it goes out
 * with the ORIGINAL version and choices, and only while they still match that fingerprint.
 */
export async function acceptDecisionAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("accept-decision", formData, () => accept(formData));
}

async function accept(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const { t, key, orderId, expectedVersion } = context;
  const refs = formData
    .getAll("lineRef")
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  // no intent at all: not a form of this screen
  if (refs.length === 0) return reloadState(t);
  const { lines, wrong } = parseAcceptLines(formData, refs);
  if (wrong.length > 0) return inputState(t, wrong);

  const fingerprint = stringField(formData, "reconcileFingerprint");
  const retry: AcceptRetry | undefined = fingerprint === "" ? undefined : { fingerprint, lines };
  const guard = await guardReturnWrite(context, retry);
  if (!guard.ok) return guardState(guard, t);

  const { returnRequest } = guard;
  const choices = new Map(lines.map((line) => [canonicalRef(line.ref), line]));
  const unchosen = returnRequest.items.filter((i) => !choices.has(canonicalRef(i.orderItemRef)));
  if (unchosen.length > 0 || lines.length !== returnRequest.items.length) {
    return inputState(
      t,
      unchosen.length > 0 ? unchosen.map((i) => `disposition_${i.orderItemRef}`) : ["items"],
    );
  }
  const submitted = returnRequest.items.map((item) => {
    const choice = choices.get(canonicalRef(item.orderItemRef))!;
    return {
      orderItemRef: item.orderItemRef,
      disposition: choice.disposition,
      itemId: choice.itemId,
      quantity: item.quantity,
    };
  });

  const result = await reach(orderId, () =>
    submitAcceptDecision(returnRequest.id, { lines: submitted, expectedVersion }, key),
  );
  if (result.outcome !== "ok") return failureState(result, t, "accept-decision");
  const { status, replay, lines: outcomes } = result.data;
  return {
    status: "success",
    result: {
      operation: "accept-decision",
      returnId: returnRequest.id,
      status,
      replay,
      lines: outcomes,
    },
  };
}

/** The generic transition: closing only. */
export async function advanceReturnAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("close", formData, () => close(formData));
}

async function close(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  if (stringField(formData, "toStatus") !== "closed") return inputState(context.t, ["toStatus"]);
  return write(
    context,
    "close",
    (r) => submitClose(r.id, context.key),
    (_data, returnId) => ({ operation: "close", returnId }),
  );
}

/** A reason or a confirmation as the API takes it: trimmed, at most this long. */
const REFUND_NOTE_MAX = 500;

/** Closes a return although its decided refund was never paid. The reason is kept with who gave it. */
export async function closeWithoutRefundAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("close-without-refund", formData, async () => {
    const context = await targeted(formData);
    if (isError(context)) return context;
    const { note } = optionalNote(formData);
    if (note === undefined || note.length > REFUND_NOTE_MAX) return inputState(context.t, ["note"]);
    return write(
      context,
      "close-without-refund",
      (r) => submitCloseWithoutRefund(r.id, note, context.key),
      (_data, returnId) => ({ operation: "close-without-refund", returnId }),
    );
  });
}

/**
 * Sends a decided refund that was never paid. The amount is the stored decision's: none is posted. A note is staff's word
 * that an earlier, unproven failure paid nothing. "Not confirmed" is an answer, not a success: the refund is then settled
 * on the order.
 */
export async function finishRefundAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("finish-refund", formData, async () => {
    const context = await targeted(formData);
    if (isError(context)) return context;
    const { note } = optionalNote(formData);
    if (note !== undefined && note.length > REFUND_NOTE_MAX) return inputState(context.t, ["note"]);
    let unconfirmed = false;
    const state = await write(
      context,
      "finish-refund",
      async (r) => {
        const result = await finishReturnRefund(r.id, note, context.key);
        unconfirmed = result.outcome === "ok" && result.data.state === "unconfirmed";
        return result;
      },
      (_data, returnId) => ({ operation: "finish-refund", returnId }),
    );
    if (!unconfirmed) return state;
    return {
      status: "error",
      message: context.t.returnRefund.unconfirmed,
      fieldErrors: {},
      kind: "check_payments",
      sent: true,
      pending: "clear",
    };
  });
}

type StoredDecision = NonNullable<ErrorState["decision"]>;

/** The refund decision a return carries, `null` when it has none. */
function refundDecisionOf(returnRequest: ReturnV2Dto): StoredDecision | null {
  return returnRequest.refundOutcome === "refund"
    ? {
        outcome: "refund",
        amountMinor: returnRequest.refundAmountMinor,
        currency: returnRequest.refundCurrency,
      }
    : null;
}

/** The same after a re-read; `unread` when it cannot be read. */
async function readRefundDecision(
  orderId: string,
  returnId: string,
): Promise<StoredDecision | null | "unread"> {
  const read = await readReturns(orderId);
  if (!read.ok) return "unread";
  const own = selectOwnReturn(read.list, orderId, returnId);
  return own.status === "found" ? refundDecisionOf(own.returnRequest) : "unread";
}

function checkPaymentsState(
  t: Dictionary,
  decision: StoredDecision | "unread",
  sent: boolean,
): ErrorState {
  return {
    status: "error",
    message: t.returnGuard.refundCheckPayments,
    fieldErrors: {},
    kind: "check_payments",
    sent,
    pending: decision === "unread" ? "keep" : "clear",
    ...(decision === "unread" ? {} : { decision }),
  };
}

/**
 * The resolution. A refund here is a DECISION; Payments moves the money after it commits, so a lost or refused answer
 * is never retried: the return is re-read, and a stored (or unreadable) decision sends the merchant to Payments.
 */
export async function resolveReturnAction(
  _previous: ReturnActionState,
  formData: FormData,
): Promise<ReturnActionState> {
  return answer("resolution", formData, () => resolve(formData));
}

/** What a refund that was decided and not paid answers. */
const AFTER_DECISION: ReadonlySet<string> = new Set([
  "REFUND_REFUSED",
  "REFUND_UNCONFIRMED",
  "RETURN_REFUND_NOT_POSSIBLE",
]);

async function resolve(formData: FormData): Promise<ReturnActionState> {
  const context = await targeted(formData);
  if (isError(context)) return context;
  const { t, key, orderId } = context;

  const raw = stringField(formData, "outcome");
  if (!(RESOLUTION_OUTCOMES as readonly string[]).includes(raw)) return inputState(t, ["outcome"]);
  const outcome = raw as ResolutionOutcomeValue;
  const amountMinor = wholeNumber(stringField(formData, "amountMinor"));
  const currency = stringField(formData, "currency").trim();
  if (outcome === "refund") {
    const wrong = [
      ...(amountMinor === null ? ["amountMinor"] : []),
      ...(currency.length === 3 ? [] : ["currency"]),
    ];
    if (wrong.length > 0) return inputState(t, wrong);
  }
  const refund =
    outcome === "refund" && amountMinor !== null ? { amountMinor, currency } : undefined;

  const guard = await guardReturnWrite(context);
  if (!guard.ok) {
    const stale = guard.returnRequest === undefined ? null : refundDecisionOf(guard.returnRequest);
    return stale === null ? guardState(guard, t) : checkPaymentsState(t, stale, false);
  }
  const { returnRequest } = guard;
  const already = refundDecisionOf(returnRequest);
  if (already !== null) return checkPaymentsState(t, already, false);

  const result = await reach(orderId, () =>
    submitResolution(returnRequest.id, { outcome, ...refund }, key),
  );
  if (result.outcome === "ok") {
    return {
      status: "success",
      result: {
        operation: "resolution",
        returnId: returnRequest.id,
        outcome,
        amountMinor: refund?.amountMinor ?? null,
        currency: refund?.currency ?? null,
      },
    };
  }
  if (refund !== undefined) {
    const stored = await readRefundDecision(orderId, returnRequest.id);
    if (stored !== null) {
      const state = checkPaymentsState(t, stored, true);
      // decided, and the API said what became of the money
      const told = result.outcome === "conflict" ? result.code : undefined;
      if (stored !== "unread" && told !== undefined && AFTER_DECISION.has(told)) {
        return { ...state, message: refusalMessage(told, t.returnGuard) };
      }
      const denied = result.outcome === "unauthorized" || result.outcome === "forbidden";
      // a denial with nothing readable: say both, and that an earlier attempt may have been decided
      return denied && stored === "unread"
        ? { ...state, message: t.returnGuard.refundNotAllowedCheckPayments }
        : state;
    }
  }
  const state = failureState(result, t, "resolution");
  // the API refuses an amount for two reasons it does not tell apart: more than can be refunded, or not verifiable
  return result.outcome === "invalid" && result.fields.some((f) => f.field === "amountMinor")
    ? { ...state, message: t.returnGuard.refundAmountRefused }
    : state;
}
