import { orderEditBlockOf, type OrderEditRefusal } from "@/lib/orders/order-edit";
import type { Dictionary } from "@/messages/en";

/** The sentence of a refusal: never a code, an id or the API's English. */
export function orderEditSentence(refusal: OrderEditRefusal, t: Dictionary): string {
  const errors: Readonly<Record<string, string>> = t.orderEdit.errors;
  switch (refusal.code) {
    case "SESSION":
      return t.formErrors.unauthorized;
    case "FORBIDDEN":
      return t.formErrors.forbidden;
    case "RELOAD_REQUIRED":
      return t.returnGuard.reloadRequired;
    case "ACCOUNT":
      return refusal.message ?? t.returnGuard.accountChanged;
    case "ORDER_NOT_EDITABLE": {
      const blockedBy = orderEditBlockOf(refusal.blockedBy);
      return blockedBy === undefined
        ? t.orderEdit.errors.ORDER_NOT_EDITABLE
        : t.orderEdit.blocked[blockedBy];
    }
    default:
      return Object.hasOwn(errors, refusal.code)
        ? (errors[refusal.code] ?? t.orderEdit.errors.generic)
        : t.orderEdit.errors.generic;
  }
}
