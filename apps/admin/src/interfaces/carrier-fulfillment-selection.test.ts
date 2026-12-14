import { computeOrderQuantities, quantityFulfilmentOf } from "@platform/fulfillment";
import type { FulfillmentOrder } from "@platform/fulfillment";
import { beforeEach, describe, expect, it } from "vitest";
import type { ShippableOrder } from "../carrier-shipping/ports";
import { carrierViewOf, selectCarrierFulfilment } from "./carrier-fulfillment-selection";

beforeEach(() => {
  expect.hasAssertions();
});

interface Spec {
  readonly id: string;
  readonly status: string;
  readonly items: readonly number[];
  readonly carrier?: boolean;
  readonly dispatched?: boolean;
}
/** Duck-typed `FulfillmentOrder` carrying exactly what `quantityFulfilmentOf` and the selector read. */
function fulfilment(spec: Spec): FulfillmentOrder {
  return {
    id: { toString: () => spec.id },
    status: { value: spec.status },
    items: spec.items.map((quantity) => ({
      productRef: { value: "p-1" },
      quantity,
      orderItemRef: "oi-1",
      variantRef: undefined,
    })),
    dispatchedAt: spec.dispatched === true ? new Date("2026-12-01T10:00:00.000Z") : undefined,
    deliveredAt: undefined,
    trackingNumber: spec.carrier === true ? { value: "TN-1" } : undefined,
    carrierReference: spec.carrier === true ? { carrier: "bosta", reference: "d-1" } : undefined,
  } as unknown as FulfillmentOrder;
}

const order = (quantity = 5, open = true): Pick<ShippableOrder, "open" | "items"> => ({
  open,
  items: [
    {
      productId: "p-1",
      orderItemRef: "oi-1",
      variantId: null,
      name: "A",
      variantTitle: null,
      quantity,
      imageUrl: null,
    },
  ],
});
const lines = [{ orderItemRef: "oi-1", productRef: "p-1", variantRef: null, quantity: 5 }];
const pick = (list: readonly FulfillmentOrder[]) =>
  selectCarrierFulfilment(
    list,
    computeOrderQuantities(lines, list.map(quantityFulfilmentOf)),
  )?.id.toString() ?? null;

describe("selectCarrierFulfilment — display selection, never 'the newest'", () => {
  it("rule 1: a consuming labelled fulfilment wins over a NEWER manual or cancelled row", () => {
    const labelled = fulfilment({
      id: "a",
      status: "tracking_assigned",
      items: [3],
      carrier: true,
    });
    expect(pick([labelled, fulfilment({ id: "b", status: "cancelled", items: [2] })])).toBe("a");
    expect(pick([labelled, fulfilment({ id: "b", status: "created", items: [2] })])).toBe("a");
  });

  it("rule 1: with two labelled consuming fulfilments, the LAST of them", () => {
    expect(
      pick([
        fulfilment({
          id: "a",
          status: "shipment_dispatched",
          items: [2],
          carrier: true,
          dispatched: true,
        }),
        fulfilment({ id: "b", status: "tracking_assigned", items: [3], carrier: true }),
        fulfilment({ id: "c", status: "cancelled", items: [1] }),
      ]),
    ).toBe("b");
  });

  it("a label on a cancelled (non-consuming) fulfilment is NOT rule 1 — it falls through", () => {
    expect(
      pick([
        fulfilment({ id: "a", status: "cancelled", items: [2], carrier: true }),
        fulfilment({ id: "b", status: "confirmed", items: [5] }),
      ]),
    ).toBe("b");
  });

  it("rule 2: no label → the single consuming fulfilment, even when newer history exists", () => {
    expect(
      pick([
        fulfilment({ id: "a", status: "confirmed", items: [5] }),
        fulfilment({ id: "b", status: "cancelled", items: [1] }),
      ]),
    ).toBe("a");
  });

  it("rule 3: no label and 0 or 2+ consuming → the last of the list; empty → null", () => {
    expect(
      pick([
        fulfilment({ id: "a", status: "created", items: [2] }),
        fulfilment({ id: "b", status: "created", items: [3] }),
      ]),
    ).toBe("b");
    expect(
      pick([
        fulfilment({ id: "a", status: "cancelled", items: [2] }),
        fulfilment({ id: "b", status: "closed", items: [3] }),
      ]),
    ).toBe("b");
    expect(pick([])).toBeNull();
  });
});

describe("carrierViewOf — canShip and the refusal reason from the SAME rule as EnsureCarrierTarget", () => {
  it("no fulfilment: shippable (a full target will be created); selected is null", () => {
    expect(carrierViewOf(order(), [])).toEqual({
      selected: null,
      canShip: true,
      shipRefusal: null,
    });
  });

  it("one whole target at any pre-dispatch status, including failed: shippable", () => {
    for (const status of [
      "created",
      "failed",
      "confirmed",
      "packing_completed",
      "tracking_assigned",
    ]) {
      const view = carrierViewOf(order(), [fulfilment({ id: "a", status, items: [5] })]);
      expect(view).toMatchObject({ canShip: true, shipRefusal: null });
      expect(view.selected?.id.toString()).toBe("a");
    }
  });

  it("partial / two / dispatched / remainder cases are CARRIER_PARTIAL_UNSUPPORTED", () => {
    const cases: readonly (readonly FulfillmentOrder[])[] = [
      [fulfilment({ id: "a", status: "created", items: [2] })],
      [
        fulfilment({ id: "a", status: "created", items: [2] }),
        fulfilment({ id: "b", status: "created", items: [3] }),
      ],
      [
        fulfilment({ id: "a", status: "shipment_dispatched", items: [2], dispatched: true }),
        fulfilment({ id: "b", status: "created", items: [3] }),
      ],
    ];
    for (const list of cases) {
      expect(carrierViewOf(order(), list)).toMatchObject({
        canShip: false,
        shipRefusal: "CARRIER_PARTIAL_UNSUPPORTED",
      });
    }
  });

  it("every ordered unit shipped is ALREADY_SHIPPED, not 'ship the rest yourself' (Opus ruling)", () => {
    const cases: readonly (readonly FulfillmentOrder[])[] = [
      [fulfilment({ id: "a", status: "shipment_dispatched", items: [5], dispatched: true })],
      [fulfilment({ id: "a", status: "delivered", items: [5], dispatched: true })],
      [
        fulfilment({ id: "a", status: "shipment_dispatched", items: [2], dispatched: true }),
        fulfilment({ id: "b", status: "shipment_dispatched", items: [3], dispatched: true }),
      ],
      [
        fulfilment({ id: "a", status: "cancelled", items: [1] }),
        fulfilment({ id: "b", status: "shipment_dispatched", items: [5], dispatched: true }),
      ],
    ];
    for (const list of cases) {
      expect(carrierViewOf(order(), list)).toMatchObject({
        canShip: false,
        shipRefusal: "ALREADY_SHIPPED",
      });
    }
  });

  it("anything short of every unit keeps CARRIER_PARTIAL_UNSUPPORTED; over-shipped data is LEGACY, not ALREADY_SHIPPED", () => {
    // 4 of 5 shipped, 1 still allocated.
    expect(
      carrierViewOf(order(), [
        fulfilment({ id: "a", status: "shipment_dispatched", items: [4], dispatched: true }),
        fulfilment({ id: "b", status: "created", items: [1] }),
      ]),
    ).toMatchObject({ canShip: false, shipRefusal: "CARRIER_PARTIAL_UNSUPPORTED" });
    // 6 shipped of 5: the accounting is anomalous, so the view asks for a review.
    expect(
      carrierViewOf(order(), [
        fulfilment({ id: "a", status: "shipment_dispatched", items: [6], dispatched: true }),
      ]),
    ).toMatchObject({ canShip: false, shipRefusal: "LEGACY_FULFILMENT_AMBIGUOUS" });
    // A closed order stays ORDER_NOT_OPEN even when everything shipped (the order check comes first).
    expect(
      carrierViewOf(order(5, false), [
        fulfilment({ id: "a", status: "shipment_dispatched", items: [5], dispatched: true }),
      ]),
    ).toMatchObject({ canShip: false, shipRefusal: "ORDER_NOT_OPEN" });
  });

  it("cancelled history + one whole target stays shippable", () => {
    expect(
      carrierViewOf(order(), [
        fulfilment({ id: "a", status: "cancelled", items: [2] }),
        fulfilment({ id: "b", status: "created", items: [5] }),
      ]),
    ).toMatchObject({ canShip: true, shipRefusal: null });
  });

  it("a closed order is ORDER_NOT_OPEN; an order with no units is just canShip=false", () => {
    expect(carrierViewOf(order(5, false), [])).toMatchObject({
      canShip: false,
      shipRefusal: "ORDER_NOT_OPEN",
    });
    expect(carrierViewOf({ open: true, items: [] }, [])).toEqual({
      selected: null,
      canShip: false,
      shipRefusal: null,
    });
  });

  it("an item the accounting cannot match is LEGACY_FULFILMENT_AMBIGUOUS", () => {
    const orphan = {
      id: { toString: () => "a" },
      status: { value: "created" },
      items: [{ productRef: { value: "p-9" }, quantity: 1, orderItemRef: "oi-missing" }],
      trackingNumber: undefined,
      carrierReference: undefined,
    } as unknown as FulfillmentOrder;
    expect(carrierViewOf(order(), [orphan])).toMatchObject({
      canShip: false,
      shipRefusal: "LEGACY_FULFILMENT_AMBIGUOUS",
    });
  });
});
