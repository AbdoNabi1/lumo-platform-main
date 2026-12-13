import type { MutationResult } from "@/lib/api/client";
import type { FormState } from "@/lib/api/mutation";
import type { Dictionary } from "@/messages/en";
import { MARK_SHIPPED_FIELD_ORDER } from "./mark-shipped-input";

/**
 * The 409 refusal codes `POST /fulfillments/:id/mark-shipped` answers with (wave 3b-1b, R10), each mapped
 * to ONE honest sentence in the dictionary. The server's own text is never shown: it is English, internal
 * and may name states a merchant has no word for.
 */
const REFUSAL_KEYS = new Map<string, keyof Dictionary["fulfillmentLifecycle"]>([
  ["SHIPMENT_PROVIDER_UNAVAILABLE", "errorProviderUnavailable"],
  ["CARRIER_MANAGED", "errorCarrierManaged"],
  ["ALREADY_SHIPPED", "errorAlreadyShipped"],
  ["FULFILLMENT_NOT_SHIPPABLE", "errorNotShippable"],
  ["PAYMENT_REFUNDED", "errorPaymentRefunded"],
  ["ORDER_NOT_OPEN", "errorOrderNotOpen"],
]);

/** The sentence for a known refusal code, or `null` for an unknown/absent one. A `Map`, never a prototype lookup. */
export function markShippedRefusalMessage(
  code: string | undefined,
  copy: Dictionary["fulfillmentLifecycle"],
): string | null {
  if (code === undefined) return null;
  const key = REFUSAL_KEYS.get(code);
  return key === undefined ? null : copy[key];
}

/**
 * What the dialog renders after the API's answer. Success only for a 2xx; a 404 (an old API without the
 * route, or a fulfillment that is gone) is an explicit error, never success; a refusal code gets its own
 * sentence; anything else gets the shared generic sentence — no raw server text is ever surfaced.
 */
export function markShippedFormState(
  result: MutationResult<unknown>,
  t: Pick<Dictionary, "formErrors" | "fulfillmentLifecycle">,
): FormState {
  switch (result.outcome) {
    case "ok":
      return { status: "success" };
    case "unauthorized":
      return { status: "error", message: t.formErrors.unauthorized, fieldErrors: {} };
    case "forbidden":
      return { status: "error", message: t.formErrors.forbidden, fieldErrors: {} };
    case "not_found":
      return {
        status: "error",
        message: t.fulfillmentLifecycle.errorNotAvailable,
        fieldErrors: {},
      };
    case "conflict":
      return {
        status: "error",
        message:
          markShippedRefusalMessage(result.code, t.fulfillmentLifecycle) ?? t.formErrors.conflict,
        fieldErrors: {},
      };
    case "invalid": {
      const fieldErrors: Record<string, string> = {};
      for (const issue of result.fields) {
        if ((MARK_SHIPPED_FIELD_ORDER as readonly string[]).includes(issue.field)) {
          fieldErrors[issue.field] = t.formErrors.invalid;
        }
      }
      return { status: "error", message: t.formErrors.invalid, fieldErrors };
    }
    case "error":
      return { status: "error", message: t.formErrors.unexpected, fieldErrors: {} };
  }
}
