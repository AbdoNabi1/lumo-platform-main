"use server";

import { cookies } from "next/headers";
import { newIdempotencyKey, toFormState, type FormState } from "@/lib/api/mutation";
import {
  advanceFulfillment,
  createFulfillment,
  fetchFulfillmentByOrder,
  markFulfillmentShipped,
  recordFulfillmentWebhook,
  reserveFulfillment,
  type CreateFulfillmentItemInput,
  type CreateFulfillmentResult,
} from "@/lib/api/fulfillment";
import type { MutationResult } from "@/lib/api/client";
import { createRefusalMessage, UNEXPECTED_CREATE_RESPONSE } from "@/lib/fulfillment/create-errors";
import { markShippedFormState } from "@/lib/fulfillment/mark-shipped-errors";
import {
  isWholeOrderRequest,
  isWholeRemainingRequest,
  type RequestedLine,
} from "@/lib/fulfillment/remaining-request";
import {
  guardLifecycleWrite,
  readFulfilmentCapability,
  staleUiRefusal,
  submittedUiVersion,
  type GuardRefusal,
} from "@/lib/fulfillment/write-guard";
import { revalidateFulfilmentScreens } from "@/lib/orders/revalidate-fulfilment";
import {
  MARK_SHIPPED_FIELD_ORDER,
  MARK_SHIPPED_LIMITS,
  validateMarkShippedInput,
} from "@/lib/fulfillment/mark-shipped-input";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { toWholeNumber } from "@/lib/products/money";

/**
 * T5.4 — the Fulfillment detail screen's write actions
 * (`app/orders/[orderId]/fulfillment/page.tsx`). Same shape every write action in this app follows
 * (`app/orders/[orderId]/returns/actions.ts`'s own T5.3 doc comment, `apps/admin-web/README.md`'s
 * recipe): parse `FormData` defensively (never trust a hidden field or a closure variable —
 * re-derive `orderId`/`fulfillmentOrderId` from the submission itself), mint exactly one
 * idempotency key per submit, call the typed `lib/api/fulfillment.ts` function, and project any
 * non-`ok` outcome through `toFormState`.
 *
 * Kept in this route's own `actions.ts` (not `app/orders/actions.ts`), same reasoning T5.3 used for
 * Returns — Fulfillment is its own write surface with its own route segment.
 */

function stringField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

async function fullDictionary() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  return dictionaryFor(locale);
}

/** What `createFulfillmentAction` answers: success carries the CREATED fulfilment's id (never "the newest"). */
export type CreateFulfillmentFormState =
  | Exclude<FormState, { readonly status: "success" }>
  | { readonly status: "success"; readonly fulfillmentOrderId: string };

type Dictionary = Awaited<ReturnType<typeof fullDictionary>>;
type ErrorState = Extract<FormState, { readonly status: "error" }>;

/** A guard refusal as the form shows it: one localized sentence, no field errors, no API call made. */
function refusalState(refusal: GuardRefusal, dictionary: Dictionary): ErrorState {
  return { status: "error", message: dictionary.fulfillmentGuard[refusal], fieldErrors: {} };
}

/** Runs one lifecycle API call: a throw is an error outcome, and the screens are revalidated either way. */
async function reachApi<T>(
  orderId: string,
  fulfillmentOrderId: string,
  call: () => Promise<MutationResult<T>>,
): Promise<MutationResult<T>> {
  let result: MutationResult<T>;
  try {
    result = await call();
  } catch {
    // The request may have reached the API before it failed: re-read the pages either way.
    result = { outcome: "error", message: "The request did not complete" };
  }
  revalidateFulfilmentScreens(orderId, fulfillmentOrderId);
  return result;
}

/**
 * Reads the checked order items off `FulfillmentCreateForm`'s `includeItem` checkboxes (their
 * values are the included item ids directly) and, for each one, its companion
 * `productRef_<id>`/`quantity_<id>` fields, keyed explicitly by that same id rather than by array
 * position — same discipline as `returns/actions.ts`'s `parseReturnCreateItems`. Wave 3b-1b (R4): the
 * optional `orderItemRef_<id>` (the order line itself) and `variantRef_<id>` (when the line sold a
 * variant) ride along the same way; an absent or blank one is simply not sent, so a form from an
 * older page still opens a fulfilment.
 */
function parseFulfillmentCreateItems(
  formData: FormData,
): readonly CreateFulfillmentItemInput[] | null {
  const includedIds = formData
    .getAll("includeItem")
    .map((value) => (typeof value === "string" ? value : ""));
  if (includedIds.length === 0) return null;

  const items: CreateFulfillmentItemInput[] = [];
  for (const id of includedIds) {
    if (id.length === 0) return null;
    const productRef = stringField(formData, `productRef_${id}`);
    const quantity = toWholeNumber(stringField(formData, `quantity_${id}`));
    if (productRef.length === 0 || quantity === null || quantity === 0) {
      return null;
    }
    const orderItemRef = stringField(formData, `orderItemRef_${id}`).trim();
    const variantRef = stringField(formData, `variantRef_${id}`).trim();
    items.push({
      productRef,
      quantity,
      ...(orderItemRef.length > 0 ? { orderItemRef } : {}),
      ...(variantRef.length > 0 ? { variantRef } : {}),
    });
  }
  return items;
}

/** What a failed create shows: a known refusal code gets its own sentence, an id-less 2xx its explicit one. */
function createFailureState(
  result: Exclude<MutationResult<CreateFulfillmentResult>, { readonly outcome: "ok" }>,
  dictionary: Dictionary,
): ErrorState {
  if (result.outcome === "conflict") {
    const known = createRefusalMessage(result.code, dictionary.fulfillmentCreateForm.errors);
    if (known !== null) return { status: "error", message: known, fieldErrors: {} };
  }
  if (result.outcome === "error" && result.message === UNEXPECTED_CREATE_RESPONSE) {
    return {
      status: "error",
      message: dictionary.fulfillmentGuard.unexpectedResponse,
      fieldErrors: {},
    };
  }
  if (result.outcome === "conflict") {
    return { status: "error", message: dictionary.formErrors.conflict, fieldErrors: {} };
  }
  const state = toFormState(result, dictionary.formErrors);
  return state.status === "error"
    ? state
    : { status: "error", message: dictionary.formErrors.unexpected, fieldErrors: {} };
}

/**
 * Opens a fulfillment order (the order page's "Fulfill items" button / quantity form). Wave 3b-1b-2:
 * - EVERY request re-reads the order's capability and facts first (`readFulfilmentCapability`), whether or not
 *   the form carries a partial marker, and fails closed: a stale or forged page cannot create partial work the
 *   server no longer offers. Once partial support is on, a form without the current UI version is refused
 *   (reload) before any write.
 * - Old API (`unsupported`): ONLY the exact whole order, after a successful singular read proves nothing exists
 *   yet; a subset, a failed read or existing work is refused here, before the POST. Whole-order-only: only the
 *   exact whole remaining (the server still refuses a second consuming fulfilment). Partial: the server judges.
 * - Success returns the CREATED id for the caller to navigate to; a 2xx without an id is an explicit error.
 *   Every outcome that reached the API revalidates (a write may have happened).
 */
export async function createFulfillmentAction(
  _previous: CreateFulfillmentFormState,
  formData: FormData,
): Promise<CreateFulfillmentFormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderRef = stringField(formData, "orderRef");
  const items = parseFulfillmentCreateItems(formData);
  if (orderRef.length === 0 || items === null) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: items === null ? { items: t.invalid } : {},
    };
  }

  const capability = await readFulfilmentCapability(orderRef);
  if (!capability.ok) return refusalState(capability.refusal, dictionary);
  const stale = staleUiRefusal(capability.mode, submittedUiVersion(formData));
  if (stale !== null) return refusalState(stale, dictionary);

  const requested: readonly RequestedLine[] = items;
  if (capability.mode === "unsupported") {
    // Old API: nothing may be inferred from the new routes. The singular read proves "nothing yet".
    const existing = await fetchFulfillmentByOrder(orderRef);
    if (existing.outcome === "ok") return refusalState("existingWork", dictionary);
    if (existing.outcome !== "not_found") return refusalState("unavailable", dictionary);
    if (!isWholeOrderRequest(requested, capability.order.items)) {
      return refusalState("subsetUnsupported", dictionary);
    }
  } else if (capability.mode === "whole-order-only") {
    const facts = capability.order.fulfillment;
    // When the server says a create is allowed, only the whole remaining is; when it says not, it refuses.
    if (
      facts !== undefined &&
      facts.canCreate.allowed &&
      !isWholeRemainingRequest(requested, facts)
    ) {
      return refusalState("partialUnavailable", dictionary);
    }
  }

  let result: MutationResult<CreateFulfillmentResult>;
  try {
    result = await createFulfillment({ orderRef, items }, newIdempotencyKey());
  } catch {
    result = { outcome: "error", message: "The request did not complete" };
  }
  // A write may have happened whatever the answer was.
  revalidateFulfilmentScreens(
    orderRef,
    result.outcome === "ok" ? result.data.fulfillmentOrderId : undefined,
  );
  if (result.outcome === "ok") {
    return { status: "success", fulfillmentOrderId: result.data.fulfillmentOrderId };
  }
  return createFailureState(result, dictionary);
}

/** Requests a stock reservation (`ReserveForm`, offered at `created`/`failed`). */
export async function reserveFulfillmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderId = stringField(formData, "orderId");
  const fulfillmentOrderId = stringField(formData, "fulfillmentOrderId");
  if (orderId.length === 0 || fulfillmentOrderId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }
  const refusal = await guardLifecycleWrite(formData, orderId, fulfillmentOrderId);
  if (refusal !== null) return refusalState(refusal, dictionary);

  const result = await reachApi(orderId, fulfillmentOrderId, () =>
    reserveFulfillment(fulfillmentOrderId, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/**
 * Records the merchant's own hand-off (`MarkShippedDialog`, offered at the seven statuses before a
 * carrier label exists). The three optional facts are trimmed and checked here with the dialog's own
 * rules (the API checks them a third time), a fresh idempotency key is minted per submit, and EVERY
 * outcome of a request that reached the API — success, refusal, even a thrown rejection — revalidates
 * the screens that show the status, because a refusal such as ALREADY_SHIPPED means the page is stale.
 * Only a 2xx is success: an old API's 404 comes back as an explicit error, never as "shipped".
 */
export async function markFulfillmentShippedAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderId = stringField(formData, "orderId");
  const fulfillmentOrderId = stringField(formData, "fulfillmentOrderId");
  if (orderId.length === 0 || fulfillmentOrderId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const checked = validateMarkShippedInput({
    carrierName: stringField(formData, "carrierName"),
    trackingNumber: stringField(formData, "trackingNumber"),
    trackingUrl: stringField(formData, "trackingUrl"),
  });
  if (!checked.ok) {
    const fieldErrors: Record<string, string> = {};
    for (const field of MARK_SHIPPED_FIELD_ORDER) {
      const problem = checked.errors[field];
      if (problem === undefined) continue;
      fieldErrors[field] =
        problem === "tooLong"
          ? dictionary.fulfillmentLifecycle.errorFieldTooLong.replace(
              "{max}",
              String(MARK_SHIPPED_LIMITS[field]),
            )
          : dictionary.fulfillmentLifecycle.errorTrackingUrl;
    }
    return { status: "error", message: t.invalid, fieldErrors };
  }

  // Capability re-read (fail closed), stale-UI refusal and ownership all precede the write.
  const refusal = await guardLifecycleWrite(formData, orderId, fulfillmentOrderId);
  if (refusal !== null) return refusalState(refusal, dictionary);

  const result = await reachApi(orderId, fulfillmentOrderId, () =>
    markFulfillmentShipped(fulfillmentOrderId, checked.value, newIdempotencyKey()),
  );
  return markShippedFormState(result, dictionary);
}

/** Records a carrier webhook (`WebhookForm`, offered at any non-terminal status). */
export async function recordFulfillmentWebhookAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderId = stringField(formData, "orderId");
  const fulfillmentOrderId = stringField(formData, "fulfillmentOrderId");
  const carrier = stringField(formData, "carrier");
  const eventId = stringField(formData, "eventId");
  const kind = stringField(formData, "kind");
  if (
    orderId.length === 0 ||
    fulfillmentOrderId.length === 0 ||
    carrier.length === 0 ||
    eventId.length === 0 ||
    kind.length === 0
  ) {
    const fieldErrors: Record<string, string> = {};
    if (carrier.length === 0) fieldErrors["carrier"] = t.invalid;
    if (eventId.length === 0) fieldErrors["eventId"] = t.invalid;
    if (kind.length === 0) fieldErrors["kind"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  const refusal = await guardLifecycleWrite(formData, orderId, fulfillmentOrderId);
  if (refusal !== null) return refusalState(refusal, dictionary);

  const result = await reachApi(orderId, fulfillmentOrderId, () =>
    recordFulfillmentWebhook(fulfillmentOrderId, { carrier, eventId, kind }, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/**
 * Advances the fulfillment order via the generic transitions route (`AdvanceForm`) — the fallback
 * offered whenever a residual (dedicated-uncovered) transition target exists
 * (`lib/fulfillment-lifecycle.ts`'s `advanceableFulfillmentStatusesFrom`).
 */
export async function advanceFulfillmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderId = stringField(formData, "orderId");
  const fulfillmentOrderId = stringField(formData, "fulfillmentOrderId");
  const toStatus = stringField(formData, "toStatus");
  if (orderId.length === 0 || fulfillmentOrderId.length === 0 || toStatus.length === 0) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: toStatus.length === 0 ? { toStatus: t.invalid } : {},
    };
  }

  const refusal = await guardLifecycleWrite(formData, orderId, fulfillmentOrderId);
  if (refusal !== null) return refusalState(refusal, dictionary);

  const result = await reachApi(orderId, fulfillmentOrderId, () =>
    advanceFulfillment(fulfillmentOrderId, toStatus, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}
