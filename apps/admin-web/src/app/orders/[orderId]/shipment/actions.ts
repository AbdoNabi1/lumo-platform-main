"use server";

import { cookies } from "next/headers";
import { newIdempotencyKey, toFormState, type FormState } from "@/lib/api/mutation";
import {
  advanceShipment,
  createShipment,
  recordShipmentWebhook,
  retryShipment,
  updateShipmentTracking,
  type CreateShipmentPackageInput,
} from "@/lib/api/shipping";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { revalidateFulfilmentScreens } from "@/lib/orders/revalidate-fulfilment";
import { toWholeNumber } from "@/lib/products/money";
import { carrierErrorMessage } from "@/lib/shipping/carrier-errors";
import type { MutationResult } from "@/lib/api/client";

/**
 * T5.4 — the Shipment detail screen's write actions (`app/orders/[orderId]/shipment/page.tsx`).
 * Same shape every write action in this app follows (`app/orders/[orderId]/fulfillment/actions.ts`'s
 * own doc comment, `apps/admin-web/README.md`'s recipe): parse `FormData` defensively (never trust
 * a hidden field or a closure variable), mint exactly one idempotency key per submit, call the
 * typed `lib/api/shipping.ts` function, and project any non-`ok` outcome through `toFormState`.
 *
 * Kept in this route's own `actions.ts` — Shipping is its own write surface with its own route
 * segment, same reasoning T5.3/T5.4's fulfillment actions used.
 */

function stringField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function optionalStringField(formData: FormData, name: string): string | undefined {
  const value = stringField(formData, name);
  return value.length > 0 ? value : undefined;
}

async function fullDictionary() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  return dictionaryFor(locale);
}

async function formErrorDictionary() {
  return (await fullDictionary()).formErrors;
}

/**
 * Void and advance can be refused with a carrier code (`CARRIER_USE_CANCEL`: Bosta shipments are
 * cancelled from the order page). Those get the localised carrier sentence; everything else keeps
 * the generic `toFormState` projection.
 */
function toShipmentFormState(
  result: MutationResult<unknown>,
  t: Awaited<ReturnType<typeof fullDictionary>>,
): FormState {
  if (
    result.outcome !== "ok" &&
    result.outcome !== "invalid" &&
    "code" in result &&
    typeof result.code === "string"
  ) {
    return {
      status: "error",
      message: carrierErrorMessage(result.code, t),
      fieldErrors: {},
    };
  }
  return toFormState(result, t.formErrors);
}

/**
 * Every screen that shows shipment or fulfilment data: a shipment mirrors into the fulfilment status, so the
 * Order Detail, the orders list, this route's own page, Home and Analytics all go stale together.
 */
function revalidateShipmentScreens(orderId: string, fulfillmentRef?: string): void {
  // The per-fulfilment page is invalidated by exact id when the write knows it, by route pattern otherwise.
  revalidateFulfilmentScreens(orderId, fulfillmentRef, {
    anyFulfilment: fulfillmentRef === undefined,
  });
}

/**
 * Runs one shipment API call that REACHES the API: a throw is an error outcome, and the screens are revalidated
 * whatever the answer was — a refusal reveals stale facts, and a timeout or rejection may follow a real state
 * change. (A failure before the API is reached, such as a malformed form, changes nothing and does not revalidate.)
 */
async function reachShipmentApi<T>(
  orderId: string,
  fulfillmentRef: string | undefined,
  call: () => Promise<MutationResult<T>>,
): Promise<MutationResult<T>> {
  let result: MutationResult<T>;
  try {
    result = await call();
  } catch {
    result = { outcome: "error", message: "The request did not complete" };
  }
  revalidateShipmentScreens(orderId, fulfillmentRef);
  return result;
}

/**
 * Reads `ShipmentCreateForm`'s repeated package rows positionally — `getAll("packageReference")`/
 * `getAll("packageItemRefs")`/`getAll("packageWeightGrams")` are aligned by array index, the same
 * technique `app/orders/actions.ts`'s `parseLineItems` (T5.2) uses for `OrderLineItemsField`, since
 * this form has no per-row id to key by (unlike the item pickers in `parseFulfillmentCreateItems`/
 * `parseReturnCreateItems`, which pick from *existing* real records). `itemRefs` is entered as a
 * comma-separated list and split/trimmed here; an empty list (or a row missing any field) fails the
 * whole submit rather than silently dropping a package.
 */
function parseShipmentCreatePackages(formData: FormData): {
  readonly packages: readonly CreateShipmentPackageInput[] | null;
  /** False when the rows do not line up, or one lacks a reference or its item refs. */
  readonly complete: boolean;
  /** The rows whose weight is not a whole number of grams. */
  readonly unreadWeights: readonly number[];
  /** The rows that weigh nothing. */
  readonly zeroWeights: readonly number[];
} {
  const references = formData
    .getAll("packageReference")
    .map((v) => (typeof v === "string" ? v : ""));
  const itemRefsRaw = formData
    .getAll("packageItemRefs")
    .map((v) => (typeof v === "string" ? v : ""));
  const weights = formData
    .getAll("packageWeightGrams")
    .map((v) => (typeof v === "string" ? v : ""));

  if (
    references.length === 0 ||
    references.length !== itemRefsRaw.length ||
    references.length !== weights.length
  ) {
    return { packages: null, complete: false, unreadWeights: [], zeroWeights: [] };
  }

  const packages: CreateShipmentPackageInput[] = [];
  const unreadWeights: number[] = [];
  const zeroWeights: number[] = [];
  let complete = true;
  for (let index = 0; index < references.length; index += 1) {
    const reference = references[index] ?? "";
    const itemRefs = (itemRefsRaw[index] ?? "")
      .split(",")
      .map((ref) => ref.trim())
      .filter((ref) => ref.length > 0);
    const weightGrams = toWholeNumber(weights[index] ?? "");
    if (weightGrams === null) unreadWeights.push(index);
    if (weightGrams === 0) zeroWeights.push(index);
    if (reference.length === 0 || itemRefs.length === 0) complete = false;
    else if (weightGrams !== null) packages.push({ reference, itemRefs, weightGrams });
  }
  const sendable = complete && unreadWeights.length === 0 && zeroWeights.length === 0;
  return {
    packages: sendable ? packages : null,
    complete,
    unreadWeights,
    zeroWeights,
  };
}

/** Opens a shipment (`ShipmentCreateForm`, shown when `fetchShipmentByFulfillment` is `not_found`). */
export async function createShipmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderId = stringField(formData, "orderId");
  const fulfillmentRef = stringField(formData, "fulfillmentRef");
  const { packages, complete, unreadWeights, zeroWeights } = parseShipmentCreatePackages(formData);
  if (orderId.length === 0 || fulfillmentRef.length === 0 || packages === null) {
    const fieldErrors: Record<string, string> = complete ? {} : { packages: t.invalid };
    for (const index of zeroWeights) fieldErrors[`packageWeightGrams-${index}`] = t.invalid;
    for (const index of unreadWeights) {
      fieldErrors[`packageWeightGrams-${index}`] = t.wholeNumber;
    }
    return { status: "error", message: t.invalid, fieldErrors };
  }

  const result = await reachShipmentApi(orderId, fulfillmentRef, () =>
    createShipment({ fulfillmentRef, packages }, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/** Appends a carrier tracking scan (`TrackingForm`, offered at the "in motion" statuses). */
export async function updateShipmentTrackingAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderId = stringField(formData, "orderId");
  const shipmentId = stringField(formData, "shipmentId");
  const description = stringField(formData, "description");
  if (orderId.length === 0 || shipmentId.length === 0 || description.length === 0) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: description.length === 0 ? { description: t.invalid } : {},
    };
  }
  const location = optionalStringField(formData, "location");

  const result = await reachShipmentApi(orderId, undefined, () =>
    updateShipmentTracking(shipmentId, { description, location }, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/** Retries a shipment from a recoverable state (`RetryForm`, offered at `rejected`/`delivery_failed`/`exception`). */
export async function retryShipmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderId = stringField(formData, "orderId");
  const shipmentId = stringField(formData, "shipmentId");
  if (orderId.length === 0 || shipmentId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: {} };
  }

  const result = await reachShipmentApi(orderId, undefined, () =>
    retryShipment(shipmentId, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/** Records a carrier webhook (`WebhookForm`, offered at any non-terminal status). */
export async function recordShipmentWebhookAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const orderId = stringField(formData, "orderId");
  const shipmentId = stringField(formData, "shipmentId");
  const carrier = stringField(formData, "carrier");
  const eventId = stringField(formData, "eventId");
  const kind = stringField(formData, "kind");
  if (
    orderId.length === 0 ||
    shipmentId.length === 0 ||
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

  const result = await reachShipmentApi(orderId, undefined, () =>
    recordShipmentWebhook(shipmentId, { carrier, eventId, kind }, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toFormState(result, t);
}

/**
 * Advances the shipment via the generic transitions route (`AdvanceForm`) — the fallback offered
 * whenever a residual (dedicated-uncovered) transition target exists
 * (`lib/shipping-lifecycle.ts`'s `advanceableShipmentStatusesFrom`).
 */
export async function advanceShipmentAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const dictionary = await fullDictionary();
  const t = dictionary.formErrors;
  const orderId = stringField(formData, "orderId");
  const shipmentId = stringField(formData, "shipmentId");
  const toStatus = stringField(formData, "toStatus");
  if (orderId.length === 0 || shipmentId.length === 0 || toStatus.length === 0) {
    return {
      status: "error",
      message: t.invalid,
      fieldErrors: toStatus.length === 0 ? { toStatus: t.invalid } : {},
    };
  }

  const result = await reachShipmentApi(orderId, undefined, () =>
    advanceShipment(shipmentId, toStatus, newIdempotencyKey()),
  );
  return result.outcome === "ok" ? { status: "success" } : toShipmentFormState(result, dictionary);
}
