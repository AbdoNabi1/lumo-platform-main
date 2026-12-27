"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { newIdempotencyKey, toFormState, type FormState } from "@/lib/api/mutation";
import {
  adjustStock,
  commitReservation,
  deactivateWarehouse,
  fetchAdjustments,
  type FetchAdjustmentsResult,
  receiveStock,
  registerWarehouse,
  releaseReservation,
  reserveStock,
  transferStock,
} from "@/lib/api/inventory";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { highestRole, readSession } from "@/lib/auth/session";
import {
  classifyStockWrite,
  provesNoStockEffect,
  validateStockBatch,
  type SaveStockBatchResult,
  type StockEntryOutcome,
} from "@/lib/inventory/stock-batch";
import { stockActionPermissionsFor } from "@/lib/inventory/stock-permissions";
import type { MutationResult } from "@/lib/api/client";
import { handleFromTitle, randomToken } from "@/lib/products/handles";
import { toSignedWholeNumber } from "@/lib/products/money";
import type { Dictionary } from "@/messages/en";

/**
 * T5.5's Inventory/Warehouse write actions (the location ones are by name since Plan 2B-3). Kept in this route's own `app/inventory/actions.ts`
 * (not `app/products/actions.ts`), even though `receiveStockAction`/`adjustStockAction` render
 * inside `ProductInventoryCard` on the Product Detail page — per the task brief, Server Actions
 * don't need to live under the route that renders them, and this keeps `products/actions.ts` from
 * ballooning across two domains. Same shape every write action in this app follows
 * (`app/products/actions.ts`'s own reference doc comment): parse `FormData` defensively (never
 * trust a hidden field for anything the server must decide), mint exactly one idempotency key per
 * submit, call the typed `lib/api/inventory.ts` function, and project any non-`ok` outcome through
 * `toFormState`.
 */

function stringField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/**
 * A typed quantity, `null` when it is not a whole number ("1,5", "10abc"). A blank box is `NaN` and
 * a negative stays negative, so each action's own rule refuses them as it did before.
 */
function intField(formData: FormData, name: string): number | null {
  const raw = stringField(formData, name).trim();
  return raw === "" ? Number.NaN : toSignedWholeNumber(raw);
}

async function formErrorDictionary() {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  return dictionaryFor(locale).formErrors;
}

/**
 * Revalidates every screen that reads a product's stock — just `ProductInventoryCard`'s own page
 * today (there is no `/inventory` list screen backing this data, per `docs/plans/BLOCKERS.md`'s
 * T5.5 entry, so there is nothing else to revalidate for a product-scoped inventory write).
 */
function revalidateProductInventory(productId: string): void {
  revalidatePath(`/products/${productId}`);
}

export async function receiveStockAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const variantId = stringField(formData, "variantId");
  const warehouseId = stringField(formData, "warehouseId");
  const quantity = intField(formData, "quantity");

  if (
    productId.length === 0 ||
    warehouseId.length === 0 ||
    quantity === null ||
    Number.isNaN(quantity) ||
    quantity <= 0
  ) {
    const fieldErrors: Record<string, string> = {};
    if (warehouseId.length === 0) fieldErrors["warehouseId"] = t.invalid;
    if (quantity === null) fieldErrors["quantity"] = t.wholeNumber;
    else if (Number.isNaN(quantity) || quantity <= 0) fieldErrors["quantity"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  // A multi-variant product needs its variant (422 otherwise); a single-variant one may leave it out.
  const result = await receiveStock(
    { productId, ...(variantId.length > 0 ? { variantId } : {}), warehouseId, quantity },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function adjustStockAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const variantId = stringField(formData, "variantId");
  const warehouseId = stringField(formData, "warehouseId");
  const onHand = intField(formData, "onHand");

  if (
    productId.length === 0 ||
    warehouseId.length === 0 ||
    onHand === null ||
    Number.isNaN(onHand) ||
    onHand < 0
  ) {
    const fieldErrors: Record<string, string> = {};
    if (warehouseId.length === 0) fieldErrors["warehouseId"] = t.invalid;
    if (onHand === null) fieldErrors["onHand"] = t.wholeNumber;
    else if (Number.isNaN(onHand) || onHand < 0) fieldErrors["onHand"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  // A multi-variant product needs its variant (422 otherwise); a single-variant one may leave it out.
  const result = await adjustStock(
    { productId, ...(variantId.length > 0 ? { variantId } : {}), warehouseId, onHand },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function reserveStockAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const warehouseId = stringField(formData, "warehouseId");
  const quantity = intField(formData, "quantity");
  const reference = stringField(formData, "reference");

  if (
    productId.length === 0 ||
    warehouseId.length === 0 ||
    quantity === null ||
    Number.isNaN(quantity) ||
    quantity <= 0 ||
    reference.length === 0
  ) {
    const fieldErrors: Record<string, string> = {};
    if (productId.length === 0) fieldErrors["productId"] = t.invalid;
    if (warehouseId.length === 0) fieldErrors["warehouseId"] = t.invalid;
    if (quantity === null) fieldErrors["quantity"] = t.wholeNumber;
    else if (Number.isNaN(quantity) || quantity <= 0) fieldErrors["quantity"] = t.invalid;
    if (reference.length === 0) fieldErrors["reference"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  const result = await reserveStock(
    { productId, warehouseId, quantity, reference },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function releaseReservationAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const warehouseId = stringField(formData, "warehouseId");
  const reservationId = stringField(formData, "reservationId");

  if (productId.length === 0 || warehouseId.length === 0 || reservationId.length === 0) {
    const fieldErrors: Record<string, string> = {};
    if (productId.length === 0) fieldErrors["productId"] = t.invalid;
    if (warehouseId.length === 0) fieldErrors["warehouseId"] = t.invalid;
    if (reservationId.length === 0) fieldErrors["reservationId"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  const result = await releaseReservation(
    { productId, warehouseId, reservationId },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function commitReservationAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const warehouseId = stringField(formData, "warehouseId");
  const reservationId = stringField(formData, "reservationId");

  if (productId.length === 0 || warehouseId.length === 0 || reservationId.length === 0) {
    const fieldErrors: Record<string, string> = {};
    if (productId.length === 0) fieldErrors["productId"] = t.invalid;
    if (warehouseId.length === 0) fieldErrors["warehouseId"] = t.invalid;
    if (reservationId.length === 0) fieldErrors["reservationId"] = t.invalid;
    return { status: "error", message: t.invalid, fieldErrors };
  }

  const result = await commitReservation(
    { productId, warehouseId, reservationId },
    newIdempotencyKey(),
  );
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** A transfer's state: `attempt` is kept while its values may already have moved the stock. */
export type TransferState =
  | Exclude<FormState, { status: "error" }>
  | (Extract<FormState, { status: "error" }> & {
      readonly attempt?: { readonly values: string; readonly key: string };
    });

export async function transferStockAction(
  previous: TransferState,
  formData: FormData,
): Promise<TransferState> {
  const t = await formErrorDictionary();
  const productId = stringField(formData, "productId");
  const sourceWarehouseId = stringField(formData, "sourceWarehouseId");
  const destinationWarehouseId = stringField(formData, "destinationWarehouseId");
  const quantity = intField(formData, "quantity");

  if (
    productId.length === 0 ||
    sourceWarehouseId.length === 0 ||
    destinationWarehouseId.length === 0 ||
    quantity === null ||
    Number.isNaN(quantity) ||
    quantity <= 0
  ) {
    const fieldErrors: Record<string, string> = {};
    if (productId.length === 0) fieldErrors["productId"] = t.invalid;
    if (sourceWarehouseId.length === 0) fieldErrors["sourceWarehouseId"] = t.invalid;
    if (destinationWarehouseId.length === 0) fieldErrors["destinationWarehouseId"] = t.invalid;
    if (quantity === null) fieldErrors["quantity"] = t.wholeNumber;
    else if (Number.isNaN(quantity) || quantity <= 0) fieldErrors["quantity"] = t.invalid;
    const held = previous.status === "error" ? previous.attempt : undefined;
    return { status: "error", message: t.invalid, fieldErrors, ...(held && { attempt: held }) };
  }

  const input = { productId, sourceWarehouseId, destinationWarehouseId, quantity };
  // One key for one set of values until the transfer itself has answered for them: sent again
  // after a lost reply, the API replays instead of moving the stock twice.
  const values = JSON.stringify(input);
  const held = previous.status === "error" ? previous.attempt : undefined;
  const key = held?.values === values ? held.key : newIdempotencyKey();
  const result = await transferStock(input, key);
  if (result.outcome === "ok") {
    revalidateProductInventory(productId);
    return { status: "success" };
  }
  const state = toFormState(result, t);
  // A refusal is stored under the key and would be replayed for a day, so it ends the attempt.
  // Only one that says it is final does: after anything else the first send may still move stock.
  const refused =
    result.outcome === "invalid" ||
    result.outcome === "not_found" ||
    (result.outcome === "conflict" && result.retryable === false);
  return refused || state.status !== "error" ? state : { ...state, attempt: { values, key } };
}

/**
 * Plan 2B-3 — adds a stock location by name. The code the API still requires is derived from the
 * name (`handleFromTitle`, upper-cased), or `LOC-XXXX` for a name with no Latin letters; if that
 * code is already taken, one more attempt appends a short random suffix.
 */
export async function addLocationAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const name = stringField(formData, "name").trim();

  if (name.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: { name: t.invalid } };
  }

  const derived = handleFromTitle(name).toUpperCase();
  const code = derived.length > 0 ? derived : `LOC-${randomToken(4).toUpperCase()}`;
  let result = await registerWarehouse({ code, name }, newIdempotencyKey());
  if (result.outcome === "conflict") {
    result = await registerWarehouse(
      { code: `${code}-${randomToken(4).toUpperCase()}`, name },
      newIdempotencyKey(),
    );
  }
  if (result.outcome === "ok") {
    revalidatePath("/inventory");
    return { status: "success" };
  }
  return toFormState(result, t);
}

export async function deactivateLocationAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const t = await formErrorDictionary();
  const warehouseId = stringField(formData, "warehouseId");

  if (warehouseId.length === 0) {
    return { status: "error", message: t.invalid, fieldErrors: { warehouseId: t.invalid } };
  }

  const result = await deactivateWarehouse(warehouseId, newIdempotencyKey());
  if (result.outcome === "ok") {
    revalidatePath("/inventory");
    return { status: "success" };
  }
  return toFormState(result, t);
}

/** The stock-adjust copy of the staff member's language, for the localized per-entry messages. */
async function stockCopy(): Promise<Dictionary["stockAdjust"]> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  return dictionaryFor(locale).stockAdjust;
}

const BELOW_COMMITTED = /below reserved/i;

/** One history page in the drawer. */
const ADJUSTMENT_PAGE_SIZE = 30;

/** The localized reason an entry was refused or left unresolved. Display only: the CLASS comes from the code. */
function entryMessage(result: MutationResult<unknown>, copy: Dictionary["stockAdjust"]): string {
  const messages = copy.server;
  switch (result.outcome) {
    case "invalid":
      return messages.refusedInvalid;
    case "forbidden":
      return messages.refusedForbidden;
    case "unauthorized":
      return messages.refusedUnauthorized;
    case "not_found":
      return messages.refusedNotFound;
    case "conflict":
      if (result.code === "CONCURRENCY") return messages.refusedConcurrency;
      if (result.code === "BUSINESS_RULE") {
        return BELOW_COMMITTED.test(result.message)
          ? messages.refusedBelowCommitted
          : messages.refusedBusinessRule;
      }
      return messages.unknownInFlight;
    case "error":
    case "ok":
      return messages.unknownLost;
  }
}

/**
 * Wave 3a-2 / T6 — saves the Inventory page's pending changes. `input` is untrusted, so a hand-written guard
 * (`validateStockBatch`, 1..100 entries, one quantity field each, distinct keys and targets, no unknown
 * field) runs first; the session's role is checked next (the API stays final). Each entry then goes to
 * `/inventory/adjust` or `/inventory/receive` in order with its own opKey as the Idempotency-Key, so a retry
 * after a lost reply resends the same key and the server answers once. Every result is classified by
 * `classifyStockWrite`: saved, refused (known to have no effect) or unknown (may have been applied).
 *
 * After ANY attempt that reached the API — saved, refused or unknown — the screens that read this stock are
 * revalidated: a refusal or an unknown outcome can still follow a partial earlier effect, and the page must
 * show what the server holds.
 */
export async function saveStockBatchAction(input: unknown): Promise<SaveStockBatchResult> {
  const copy = await stockCopy();
  const checked = validateStockBatch(input);
  if (!checked.ok) return { status: "invalid", message: copy.server.invalidBatch };

  const session = await readSession();
  const permissions = stockActionPermissionsFor(highestRole(session?.roles ?? []));
  if (!permissions.canAdjust) return { status: "forbidden", message: copy.server.forbidden };

  const results: StockEntryOutcome[] = [];
  const touchedProducts = new Set<string>();
  for (const entry of checked.value.entries) {
    touchedProducts.add(entry.request.body.productId);
    let result: MutationResult<{ readonly available: number }>;
    try {
      result =
        entry.request.endpoint === "adjust"
          ? await adjustStock(entry.request.body, entry.opKey)
          : await receiveStock(entry.request.body, entry.opKey);
    } catch {
      result = { outcome: "error", message: "The request failed" };
    }
    const kind = classifyStockWrite(result);
    if (kind === "saved" && result.outcome === "ok") {
      results.push({ opKey: entry.opKey, outcome: "saved", available: result.data.available });
    } else if (kind === "refused") {
      results.push({
        opKey: entry.opKey,
        outcome: "refused",
        message: entryMessage(result, copy),
        rolledBack: provesNoStockEffect(result),
      });
    } else {
      results.push({ opKey: entry.opKey, outcome: "unknown", message: entryMessage(result, copy) });
    }
  }

  revalidatePath("/inventory");
  revalidatePath("/products");
  for (const productId of touchedProducts) revalidatePath(`/products/${productId}`);
  return { status: "ok", results };
}

/**
 * The history drawer's reads. `fetchAdjustments` is server-only (it carries the session's credential), so the
 * browser asks through this action. `inventory:read` is enforced by the API; the input is untrusted, so only
 * a non-blank product and variant (and an optional short cursor) get through.
 */
export async function loadAdjustmentsAction(input: unknown): Promise<FetchAdjustmentsResult> {
  const record =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  const productId = record?.["productId"];
  const variantId = record?.["variantId"];
  const after = record?.["after"];
  const includeOrderShipments = record?.["includeOrderShipments"];
  const known =
    record !== null &&
    Object.keys(record).every((key) =>
      ["productId", "variantId", "after", "includeOrderShipments"].includes(key),
    );
  if (
    !known ||
    typeof productId !== "string" ||
    productId.length === 0 ||
    productId.length > 200 ||
    typeof variantId !== "string" ||
    variantId.length === 0 ||
    variantId.length > 200 ||
    (after !== undefined &&
      (typeof after !== "string" || after.length === 0 || after.length > 200)) ||
    (includeOrderShipments !== undefined && typeof includeOrderShipments !== "boolean")
  ) {
    return { outcome: "error", message: "Invalid history request" };
  }
  return fetchAdjustments({
    productId,
    variantId,
    first: ADJUSTMENT_PAGE_SIZE,
    ...(after !== undefined ? { after } : {}),
    // The shipped-order rows are opt-in (wave 3b-1b); `false` is the same as not asking.
    ...(includeOrderShipments === true ? { includeOrderShipments: true } : {}),
  });
}
