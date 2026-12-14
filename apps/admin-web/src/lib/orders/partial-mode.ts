import type { OrderFulfilmentFactsDto } from "@/lib/api/orders";

/**
 * Wave 3b-1b-2 — which fulfilment UI an order page may show, decided ONLY from what the server sent.
 *
 * - `unsupported`: an older API (no capability or no facts). Today's whole-order flow, singular reads, no
 *   steppers and no per-fulfilment cards; absence is never "zero remaining" and never "every line is free".
 * - `whole-order-only`: the new API with the flag off. Remaining numbers come from the facts; creation
 *   submits the whole remaining and the API refuses a second consuming fulfilment.
 * - `partial`: the new API with the flag on. The full quantity UI.
 *
 * Pure and client-safe (types only); never derive "remaining" from the status enum or the newest fulfilment.
 */
export type PartialMode = "unsupported" | "whole-order-only" | "partial";

export function partialMode(order: {
  readonly supportsPartialFulfillment?: boolean | undefined;
  readonly fulfillment?: OrderFulfilmentFactsDto | undefined;
}): PartialMode {
  if (order.supportsPartialFulfillment === undefined || order.fulfillment === undefined) {
    return "unsupported";
  }
  return order.supportsPartialFulfillment ? "partial" : "whole-order-only";
}
