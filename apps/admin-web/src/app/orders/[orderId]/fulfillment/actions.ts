"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { newIdempotencyKey, toFormState, type FormState } from "@/lib/api/mutation";
import {
  advanceFulfillment,
  createFulfillment,
  markFulfillmentShipped,
  recordFulfillmentWebhook,
  reserveFulfillment,
  type CreateFulfillmentItemInput,
} from "@/lib/api/fulfillment";
import type { MutationResult } from "@/lib/api/client";
import { markShippedFormState } from "@/lib/fulfillment/mark-shipped-errors";
import {
  MARK_SHIPPED_FIELD_ORDER,
  MARK_SHIPPED_LIMITS,
  validateMarkShippedInput,
} from "@/lib/fulfillment/mark-shipped-input";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";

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

async function formErrorDictionary() {
  return (await fullDictionary()).formErrors;
}

/** Every screen that shows fulfillment data — the orders list, the Order Detail page, this route's own page and the shipment page. */
function revalidateFulfillmentScreens(orderId: string): void {
  // The list's fulfilment column, the "to fulfil" counts and the order's own card all read the status.
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(`/orders/${orderId}/fulfillment`);
  // The Shipping panel/screen resolve through the fulfillment order, so a fulfillment write can
  // change what they show (e.g. once a fulfillment order first exists).
  revalidatePath(`/orders/${orderId}/shipment`);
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
    const quantity = Number.parseInt(stringField(formData, `quantity_${id}`), 10);
    if (productRef.length === 0 || Number.isNaN(quantity) || quantity <= 0) {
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

/** Opens a fulfillment order (`FulfillmentCreateForm`, shown when `fetchFulfillmentByOrder` is `not_found`). */
export async function createFulfillmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderRef = stringField(formData, "orderRef");
  const items = parseFulfillmentCreateItems(formData);
  if (orderRef.length === 0 || items === null) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: items === null ? { items: t.invalid } : {},
    };
  }

  const result = await createFulfillment({ orderRef, items }, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidateFulfillmentScreens(orderRef);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** Requests a stock reservation (`ReserveForm`, offered at `created`/`failed`). */
export async function reserveFulfillmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderId = stringField(formData, "orderId");
  const fulfillmentOrderId = stringField(formData, "fulfillmentOrderId");
  if (orderId.length === 0 || fulfillmentOrderId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const result = await reserveFulfillment(fulfillmentOrderId, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidateFulfillmentScreens(orderId);
    return { status: "success" };
  }
  return toFormState(result, t);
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

  let result: MutationResult<unknown>;
  try {
    result = await markFulfillmentShipped(fulfillmentOrderId, checked.value, newIdempotencyKey());
  } catch {
    // The request may have reached the API before it failed: re-read the pages either way.
    result = { outcome: "error", message: "The request did not complete" };
  }
  revalidateFulfillmentScreens(orderId);
  return markShippedFormState(result, dictionary);
}

/** Records a carrier webhook (`WebhookForm`, offered at any non-terminal status). */
export async function recordFulfillmentWebhookAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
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

  const result = await recordFulfillmentWebhook(
    fulfillmentOrderId,
    { carrier, eventId, kind },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateFulfillmentScreens(orderId);
    return { status: "success" };
  }
  return toFormState(result, t);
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
  const t = await formErrorDictionary();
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

  const result = await advanceFulfillment(fulfillmentOrderId, toStatus, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidateFulfillmentScreens(orderId);
    return { status: "success" };
  }
  return toFormState(result, t);
}
