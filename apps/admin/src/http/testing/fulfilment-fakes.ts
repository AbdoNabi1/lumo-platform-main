import type { FulfillmentOrder } from "@platform/fulfillment";
import type { OrderLineSummary } from "@platform/orders";

/**
 * Structural fulfilment fakes for the reader unit tests (wave 3b-1b-2). The accounting reads exactly
 * `id`, `orderRef`, `status.value`, `items`, `dispatchedAt`, `deliveredAt` and `trackingNumber.value`
 * through `quantityFulfilmentOf`, so a fake with those fields is what the real batch read would answer.
 * The e2e suites use the real in-memory graph instead.
 */
export interface FakeFulfilmentSpec {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly items: readonly {
    readonly productRef: string;
    readonly quantity: number;
    readonly orderItemRef?: string;
    readonly variantRef?: string;
  }[];
  readonly dispatchedAt?: Date;
  readonly deliveredAt?: Date;
  readonly trackingNumber?: string;
}

export function fakeFulfilment(spec: FakeFulfilmentSpec): FulfillmentOrder {
  return {
    id: { toString: () => spec.id },
    orderRef: spec.orderRef,
    status: { value: spec.status },
    items: spec.items.map((item) => ({
      productRef: { value: item.productRef },
      quantity: item.quantity,
      orderItemRef: item.orderItemRef,
      variantRef: item.variantRef,
    })),
    dispatchedAt: spec.dispatchedAt,
    deliveredAt: spec.deliveredAt,
    trackingNumber: spec.trackingNumber === undefined ? undefined : { value: spec.trackingNumber },
  } as unknown as FulfillmentOrder;
}

/** What `allFulfillmentsOfOrders` answers: a map grouped per order, oldest first; orders with none absent. */
export function groupedFulfilments(fulfilments: readonly FulfillmentOrder[]): {
  readonly status: 200;
  readonly body: ReadonlyMap<string, readonly FulfillmentOrder[]>;
} {
  const grouped = new Map<string, FulfillmentOrder[]>();
  for (const fulfilment of fulfilments) {
    const bucket = grouped.get(fulfilment.orderRef);
    if (bucket === undefined) grouped.set(fulfilment.orderRef, [fulfilment]);
    else bucket.push(fulfilment);
  }
  return { status: 200, body: grouped };
}

/** What `orderLinesOfOrders` answers for Home. */
export function groupedLines(lines: Readonly<Record<string, readonly OrderLineSummary[]>>): {
  readonly status: 200;
  readonly body: ReadonlyMap<string, readonly OrderLineSummary[]>;
} {
  return { status: 200, body: new Map(Object.entries(lines)) };
}
