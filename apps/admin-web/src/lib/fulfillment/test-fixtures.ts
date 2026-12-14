import type { FulfillmentDetailDto } from "@/lib/api/fulfillment";
import type {
  OrderDetailDto,
  OrderDetailItemDto,
  OrderFulfilmentFactsDto,
  OrderFulfilmentLineDto,
} from "@/lib/api/orders";

/**
 * Test fixtures for the wave 3b-1b-2 fulfilment screens: an order with two lines (a: 5 units of product-a,
 * b: 2 units of product-b), the server's facts for it, and fulfilments. Low-entropy fake ids only.
 */
export const ORDER_ID = "order-1";

export function item(
  overrides: Partial<OrderDetailItemDto> & { readonly id: string },
): OrderDetailItemDto {
  return {
    productId: `product-${overrides.id}`,
    name: `Product ${overrides.id}`,
    variantRef: null,
    sku: null,
    variantTitle: null,
    unitPriceMinor: 1000,
    quantity: 1,
    lineTotalMinor: 1000,
    ...overrides,
  };
}

export const LINE_A = item({ id: "a", quantity: 5, lineTotalMinor: 5000, variantRef: "variant-a" });
export const LINE_B = item({ id: "b", quantity: 2, lineTotalMinor: 2000 });

export function factLine(
  base: OrderDetailItemDto,
  overrides: Partial<OrderFulfilmentLineDto> = {},
): OrderFulfilmentLineDto {
  return {
    orderItemRef: base.id,
    productRef: base.productId,
    variantRef: base.variantRef,
    orderedUnits: base.quantity,
    allocatedUnits: 0,
    allocatedUnshippedUnits: 0,
    shippedUnits: 0,
    deliveredUnits: 0,
    remainingToAllocate: base.quantity,
    state: "exact",
    ...overrides,
  };
}

/** Nothing fulfilled yet: 5 + 2 ordered, all remaining. */
export function untouchedFacts(
  overrides: Partial<OrderFulfilmentFactsDto> = {},
): OrderFulfilmentFactsDto {
  return {
    status: "unfulfilled",
    exact: true,
    totals: {
      orderedUnits: 7,
      allocatedUnits: 0,
      allocatedUnshippedUnits: 0,
      shippedUnits: 0,
      deliveredUnits: 0,
      remainingToAllocate: 7,
      knownRemainingToAllocate: 7,
    },
    lines: [factLine(LINE_A), factLine(LINE_B)],
    warnings: [],
    canCreate: { allowed: true, reason: null },
    canUseWholeOrderCarrier: { allowed: true, reason: null, targetFulfillmentId: null },
    ...overrides,
  };
}

/** Two of the five `a` units are in a shipped fulfilment: 3 + 2 remain. */
export function partialFacts(
  overrides: Partial<OrderFulfilmentFactsDto> = {},
): OrderFulfilmentFactsDto {
  return untouchedFacts({
    status: "partially_fulfilled",
    totals: {
      orderedUnits: 7,
      allocatedUnits: 2,
      allocatedUnshippedUnits: 0,
      shippedUnits: 2,
      deliveredUnits: 0,
      remainingToAllocate: 5,
      knownRemainingToAllocate: 5,
    },
    lines: [
      factLine(LINE_A, {
        allocatedUnits: 2,
        shippedUnits: 2,
        remainingToAllocate: 3,
      }),
      factLine(LINE_B),
    ],
    canUseWholeOrderCarrier: {
      allowed: false,
      reason: "CARRIER_PARTIAL_UNSUPPORTED",
      targetFulfillmentId: null,
    },
    ...overrides,
  });
}

/** An order as the NEW API sends it. `supportsPartialFulfillment` says whether the flag is on. */
export function newApiOrder(
  options: {
    readonly partial: boolean;
    readonly facts?: OrderFulfilmentFactsDto;
  } & Partial<OrderDetailDto>,
): OrderDetailDto {
  const { partial, facts, ...rest } = options;
  return {
    id: ORDER_ID,
    orderNumber: "1001",
    customerRef: "customer-1",
    status: "placed",
    currency: "EGP",
    totalMinor: 7000,
    createdAt: "2026-12-01T10:00:00.000Z",
    items: [LINE_A, LINE_B],
    shippingAddress: {
      line1: "1 Street",
      city: "Cairo",
      postalCode: "11511",
      country: "EG",
      recipientName: "Sam",
      phone: null,
      line2: null,
    },
    billingAddress: null,
    totals: null,
    checkoutRef: null,
    paymentRef: null,
    fulfillmentRef: null,
    history: [],
    paymentStatus: "pending",
    fulfillmentStatus: facts?.status ?? "unfulfilled",
    paymentProvider: "cod",
    shippingMethod: null,
    refundable: false,
    supportsPartialFulfillment: partial,
    fulfillment: facts ?? untouchedFacts(),
    ...rest,
  };
}

/** An order as an OLD API sends it: no capability, no facts. */
export function oldApiOrder(overrides: Partial<OrderDetailDto> = {}): OrderDetailDto {
  const {
    supportsPartialFulfillment: _capability,
    fulfillment: _facts,
    ...base
  } = newApiOrder({
    partial: false,
  });
  return {
    ...base,
    fulfillmentStatus: "unfulfilled",
    ...overrides,
  };
}

export function fulfillmentDto(
  overrides: Partial<FulfillmentDetailDto> & { readonly id: string },
): FulfillmentDetailDto {
  return {
    orderRef: ORDER_ID,
    status: "created",
    items: [
      { productRef: LINE_A.productId, quantity: 2, orderItemRef: "a", variantRef: "variant-a" },
    ],
    carrier: null,
    carrierShipmentId: null,
    trackingNumber: null,
    deliveredAt: null,
    packages: [],
    ...overrides,
  };
}
