/**
 * The order page's fulfillment card heading id. It is always on the page, so after "Mark as shipped" is
 * recorded (and the control that opened the dialog is dropped by the re-read) focus can rest here instead of
 * falling to the body. A tiny module of its own so a Client Component can take it without pulling the card.
 */
export const ORDER_FULFILLMENT_HEADING_ID = "order-fulfillment-heading";
