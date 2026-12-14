import {
  carrierAvailability,
  createAvailability,
  quantityFulfilmentOf,
  type OrderQuantities,
  type QuantityOrderLine,
} from "@platform/fulfillment";
import type { OrderFulfillmentStatus } from "@platform/orders";
import { carrierRefusalShown } from "../interfaces/carrier-fulfillment-selection";
import type { OrderFulfilmentFacts } from "./fulfillment-statuses-of";

/**
 * Wave 3b-1b-2 — the wire form of an order's fulfilment facts (order DETAIL). Every number is the
 * accounting's own (`computeOrderQuantities`); this file maps and names, it never adds, subtracts or clamps.
 * `null` means UNKNOWN (a blocked legacy product), which a client must show as "needs review", never as 0.
 *
 * Optional on the wire from an older API's point of view: a client that does not find `fulfillment` (or
 * `supportsPartialFulfillment`) on a response must treat partial fulfilment as unsupported.
 */
export interface OrderFulfilmentLineDto {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly orderedUnits: number;
  /** shipped + unshipped existing work; `null` = unknown. */
  readonly allocatedUnits: number | null;
  /** The "existing work" quantity (allocated, not shipped yet). */
  readonly allocatedUnshippedUnits: number | null;
  /** What the wire calls "fulfilled". */
  readonly shippedUnits: number | null;
  readonly deliveredUnits: number | null;
  /** The ONLY "Unfulfilled" number a UI may print. */
  readonly remainingToAllocate: number | null;
  readonly state: "exact" | "unknown" | "anomalous";
}

export interface OrderFulfilmentWarningDto {
  readonly code: string;
  readonly fulfillmentId?: string;
  readonly orderItemRef?: string;
  readonly productRef?: string;
}

export interface OrderFulfilmentFactsDto {
  readonly status: OrderFulfillmentStatus;
  /** No line is unknown/anomalous and there is no warning. */
  readonly exact: boolean;
  readonly totals: {
    readonly orderedUnits: number;
    readonly allocatedUnits: number | null;
    readonly allocatedUnshippedUnits: number | null;
    readonly shippedUnits: number | null;
    readonly deliveredUnits: number | null;
    readonly remainingToAllocate: number | null;
    readonly knownRemainingToAllocate: number;
  };
  readonly lines: readonly OrderFulfilmentLineDto[];
  readonly warnings: readonly OrderFulfilmentWarningDto[];
  /** Whether a (new) fulfilment may be created now — `CreateRefusalReason` when not. Refund state is not folded in. */
  readonly canCreate: { readonly allowed: boolean; readonly reason: string | null };
  /** Whether the whole-order carrier may start — `CarrierRefusalReason | "ALREADY_SHIPPED"` when not. */
  readonly canUseWholeOrderCarrier: {
    readonly allowed: boolean;
    readonly reason: string | null;
    readonly targetFulfillmentId: string | null;
  };
}

export function toOrderFulfilmentFactsDto(
  facts: OrderFulfilmentFacts,
  context: { readonly orderOpen: boolean; readonly partialEnabled: boolean },
): OrderFulfilmentFactsDto {
  const q: OrderQuantities = facts.quantities;
  const create = createAvailability(q, context);
  // The order's lines, as the accounting saw them (ordered units = the line quantity).
  const lines: readonly QuantityOrderLine[] = q.lines.map((line) => ({
    orderItemRef: line.orderItemRef,
    productRef: line.productRef,
    variantRef: line.variantRef,
    quantity: line.orderedUnits,
  }));
  const carrier = carrierAvailability(q, lines, facts.fulfilments.map(quantityFulfilmentOf), {
    orderOpen: context.orderOpen,
  });
  return {
    status: facts.status,
    exact: q.exact,
    totals: {
      orderedUnits: q.totals.orderedUnits,
      allocatedUnits: q.totals.allocatedUnits,
      allocatedUnshippedUnits: q.totals.allocatedUnshippedUnits,
      shippedUnits: q.totals.shippedUnits,
      deliveredUnits: q.totals.deliveredUnits,
      remainingToAllocate: q.totals.remainingToAllocate,
      knownRemainingToAllocate: q.totals.knownRemainingToAllocate,
    },
    lines: q.lines.map((line) => ({
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: line.variantRef,
      orderedUnits: line.orderedUnits,
      allocatedUnits: line.allocatedUnits,
      allocatedUnshippedUnits: line.allocatedUnshippedUnits,
      shippedUnits: line.shippedUnits,
      deliveredUnits: line.deliveredUnits,
      remainingToAllocate: line.remainingToAllocate,
      state: line.state,
    })),
    warnings: q.warnings.map((warning) => ({
      code: warning.code,
      ...(warning.fulfillmentId === undefined ? {} : { fulfillmentId: warning.fulfillmentId }),
      ...(warning.orderItemRef === undefined ? {} : { orderItemRef: warning.orderItemRef }),
      ...(warning.productRef === undefined ? {} : { productRef: warning.productRef }),
    })),
    canCreate: { allowed: create.allowed, reason: create.reason },
    canUseWholeOrderCarrier: {
      allowed: carrier.allowed,
      reason: carrierRefusalShown(carrier.reason, q),
      targetFulfillmentId: carrier.targetFulfillmentId,
    },
  };
}
