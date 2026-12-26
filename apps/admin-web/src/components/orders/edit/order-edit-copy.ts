import { orderEditBlockOf, type OrderEditRefusal } from "@/lib/orders/order-edit";
import type { Dictionary } from "@/messages/en";

/** Whether the API refused the discount itself, which its card then says. */
export const refusesDiscount = (refusal: OrderEditRefusal | null): boolean =>
  refusal?.fields?.some((field) => field === "discount" || field.startsWith("discount.")) === true;

/** The sentence of a refusal: never a code, an id or the API's English. */
export function orderEditSentence(
  refusal: OrderEditRefusal,
  t: Dictionary,
  /** A discount given by hand is on: a total of nothing is then its doing. */
  discounted: boolean,
): string {
  const errors: Readonly<Record<string, string>> = t.orderEdit.errors;
  if (discounted && refusal.code === "TOTAL_OUT_OF_RANGE") return t.orderEdit.custom.nothingLeft;
  // what is wrong with it is said at its card
  if (refusesDiscount(refusal)) return errors["generic"] ?? "";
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
