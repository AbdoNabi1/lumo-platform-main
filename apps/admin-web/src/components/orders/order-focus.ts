/** The order page's own heading: where focus goes when the control that had it is gone. Client-safe. */
export const ORDER_TITLE_ID = "order-title";
/** The heading of the card about a refund that is not confirmed. */
export const UNCONFIRMED_REFUND_TITLE_ID = "unconfirmed-refund-title";

/** The edit page's heading. */
export const ORDER_EDIT_TITLE_ID = "order-edit-title";

/** The refund page's heading. */
export const REFUND_TITLE_ID = "refund-title";

/** Focuses `id` unless focus is already on something that is still there. */
export function focusIfLost(id: string): void {
  const active = document.activeElement;
  if (active === null || active === document.body) document.getElementById(id)?.focus();
}
