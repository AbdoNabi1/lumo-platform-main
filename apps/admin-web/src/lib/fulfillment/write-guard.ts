import { fetchFulfillmentById, fetchFulfillmentByOrder } from "@/lib/api/fulfillment";
import { fetchOrder, type OrderDetailDto } from "@/lib/api/orders";
import { partialMode, type PartialMode } from "@/lib/orders/partial-mode";
import { FULFILLMENT_UI_VERSION, FULFILLMENT_UI_VERSION_FIELD } from "./ui-version";

/**
 * Wave 3b-1b-2 — what every fulfilment-mutating server action checks BEFORE it calls the API (Sol review 2 #1,
 * #2; amendments-1 R11). The merchant's page may be stale (an old tab, a flag that flipped, a forged hidden
 * field), so the action re-reads the order's capability itself on EVERY request and fails closed: a read that
 * does not answer refuses the write. This is stale-UI protection and an ownership check, not authorization —
 * the API's own capacity, ownership and role checks still judge the write.
 */

/** Keys of `dictionary.fulfillmentGuard`: one localized sentence per refusal. */
export type GuardRefusal =
  | "capabilityUnavailable"
  | "reloadRequired"
  | "notFound"
  | "unavailable"
  | "existingWork"
  | "subsetUnsupported"
  | "partialUnavailable";

export type CapabilityRead =
  | { readonly ok: true; readonly mode: PartialMode; readonly order: OrderDetailDto }
  | { readonly ok: false; readonly refusal: "capabilityUnavailable" };

/** Re-reads the order's capability + facts. Any read that is not `ok` fails closed. */
export async function readFulfilmentCapability(orderId: string): Promise<CapabilityRead> {
  const result = await fetchOrder(orderId);
  if (result.outcome !== "ok") return { ok: false, refusal: "capabilityUnavailable" };
  return { ok: true, mode: partialMode(result.order), order: result.order };
}

/** The UI version the submitted form carries ("" when absent — an old page). */
export function submittedUiVersion(formData: FormData): string {
  const value = formData.get(FULFILLMENT_UI_VERSION_FIELD);
  return typeof value === "string" ? value : "";
}

/** Once partial support is ON, a form that does not carry the current UI version is refused. */
export function staleUiRefusal(mode: PartialMode, uiVersion: string): GuardRefusal | null {
  return mode === "partial" && uiVersion !== FULFILLMENT_UI_VERSION ? "reloadRequired" : null;
}

/**
 * The fulfilment a lifecycle write names must belong to the order the form names (a hidden `orderId` is
 * client-controlled). New API: the by-id read must return `orderRef === orderId`. Old API (`unsupported`):
 * the singular read must return BOTH `orderRef === orderId` and `id === submitted id` — never the newest id
 * substituted for the requested one. A missing new route on a new API is a refusal, never a downgrade.
 */
export async function checkFulfilmentOwnership(
  mode: PartialMode,
  orderId: string,
  fulfillmentOrderId: string,
): Promise<GuardRefusal | null> {
  if (mode === "unsupported") {
    const legacy = await fetchFulfillmentByOrder(orderId);
    if (legacy.outcome === "ok") {
      return legacy.fulfillment.orderRef === orderId && legacy.fulfillment.id === fulfillmentOrderId
        ? null
        : "notFound";
    }
    return legacy.outcome === "not_found" ? "notFound" : "unavailable";
  }
  const found = await fetchFulfillmentById(fulfillmentOrderId);
  if (found.outcome === "ok") return found.fulfillment.orderRef === orderId ? null : "notFound";
  return found.outcome === "not_found" ? "notFound" : "unavailable";
}

/**
 * The whole sequence for reserve / advance / mark-shipped / webhook: capability re-read (fail closed), stale
 * UI refusal, ownership. Returns the refusal, or `null` when the write may go ahead.
 */
export async function guardLifecycleWrite(
  formData: FormData,
  orderId: string,
  fulfillmentOrderId: string,
): Promise<GuardRefusal | null> {
  const capability = await readFulfilmentCapability(orderId);
  if (!capability.ok) return capability.refusal;
  const stale = staleUiRefusal(capability.mode, submittedUiVersion(formData));
  if (stale !== null) return stale;
  return checkFulfilmentOwnership(capability.mode, orderId, fulfillmentOrderId);
}
