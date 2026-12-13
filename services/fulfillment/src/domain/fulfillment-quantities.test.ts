import { ProductRef, UniqueEntityId } from "@platform/domain";
import { beforeEach, describe, expect, it } from "vitest";
import {
  fixtureId,
  lineRef,
  MARKER,
  orderLine,
  productRef,
  storedFulfilment,
  storedItem,
  variantRef,
} from "../testing/quantity-fixtures";
import { FulfillmentOrder } from "./fulfillment-order";
import {
  canonicaliseRequest,
  carrierAvailability,
  checkAllocation,
  classifyFulfilment,
  computeOrderQuantities,
  createAvailability,
  CONSUMPTION_CLASSES,
  deriveAggregateStatus,
  EXACTNESS_INVALIDATING_WARNINGS,
  quantityFulfilmentOf,
  remainingRequest,
  wholeOrderRequest,
  type AggregateFulfilmentStatus,
  type ConsumptionClass,
  type QuantityFulfilment,
  type QuantityOrderLine,
  type QuantityWarningCode,
} from "./fulfillment-quantities";
import { FulfillmentItem } from "./value-objects/fulfillment-item";
import type { FulfillmentStatusValue } from "./value-objects/fulfillment-status";

beforeEach(() => {
  expect.hasAssertions();
});

const ALL_STATUSES: readonly FulfillmentStatusValue[] = [
  "created",
  "reservation_requested",
  "confirmed",
  "failed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
  "shipment_created",
  "tracking_assigned",
  "shipment_dispatched",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "returned",
  "cancelled",
  "closed",
];

/** The C1 §2 status table, row for row: [status, class, allocates, shipped, delivered]. */
const STATUS_TABLE: readonly (readonly [string, ConsumptionClass, boolean, boolean, boolean])[] = [
  ["created", "allocated", true, false, false],
  ["reservation_requested", "allocated", true, false, false],
  ["confirmed", "allocated", true, false, false],
  ["failed", "allocated", true, false, false],
  ["picking_started", "allocated", true, false, false],
  ["picking_completed", "allocated", true, false, false],
  ["packing_started", "allocated", true, false, false],
  ["packing_completed", "allocated", true, false, false],
  ["shipment_created", "allocated", true, false, false],
  ["tracking_assigned", "allocated", true, false, false],
  ["shipment_dispatched", "shipped", true, true, false],
  ["in_transit", "shipped", true, true, false],
  ["out_for_delivery", "shipped", true, true, false],
  ["delivered", "delivered", true, true, true],
  ["delivery_failed", "shipped", true, true, false],
  ["returned", "shipped", true, true, false],
  ["cancelled", "released", false, false, false],
  ["closed", "released", false, false, false],
];

const ONE_LINE = [orderLine(1, 1, 5)];

function quantitiesOf(status: string, extra = {}, qty = 5) {
  return computeOrderQuantities(ONE_LINE, [
    storedFulfilment(1, status, [storedItem(1, qty, 1)], extra),
  ]);
}

describe("classifyFulfilment — every status, with and without evidence", () => {
  it("pins all 18 lifecycle statuses (table covers the whole union)", () => {
    expect(STATUS_TABLE.map(([status]) => status)).toEqual([...ALL_STATUSES]);
  });

  it.each(STATUS_TABLE)(
    "%s -> %s (allocates=%s shipped=%s delivered=%s) and per-line units agree",
    (status, expectedClass, allocates, shipped, delivered) => {
      const verdict = classifyFulfilment(storedFulfilment(1, status, []));
      expect(verdict).toEqual({ class: expectedClass, warnings: [] });
      const line = quantitiesOf(status).lines[0];
      expect(line?.allocatedUnits).toBe(allocates ? 5 : 0);
      expect(line?.shippedUnits).toBe(shipped ? 5 : 0);
      expect(line?.deliveredUnits).toBe(delivered ? 5 : 0);
      expect(line?.remainingToAllocate).toBe(allocates ? 0 : 5);
    },
  );

  it("dispatch marker wins on every non-delivered, non-post-dispatch status (anomaly warned unless closed)", () => {
    for (const status of ALL_STATUSES) {
      const verdict = classifyFulfilment(storedFulfilment(1, status, [], { dispatchedAt: MARKER }));
      const delivered = status === "delivered";
      const postDispatch = [
        "shipment_dispatched",
        "in_transit",
        "out_for_delivery",
        "delivery_failed",
        "returned",
      ].includes(status);
      expect(verdict.class).toBe(delivered ? "delivered" : "shipped");
      const anomaly = !delivered && !postDispatch && status !== "closed";
      expect(verdict.warnings).toEqual(anomaly ? ["DISPATCH_MARKER_ON_NONSHIPPED_STATUS"] : []);
    }
    expect(
      classifyFulfilment(storedFulfilment(1, "weird", [], { dispatchedAt: MARKER })).warnings,
    ).toEqual(["DISPATCH_MARKER_ON_NONSHIPPED_STATUS"]);
  });

  it("manual dispatch without tracking is shipped (marker only)", () => {
    expect(
      quantitiesOf("shipment_dispatched", { dispatchedAt: MARKER }).lines[0]?.shippedUnits,
    ).toBe(5);
  });

  it("legacy closed: no evidence releases, deliveredAt or tracking ships (never delivered)", () => {
    expect(classifyFulfilment(storedFulfilment(1, "closed", [])).class).toBe("released");
    expect(
      classifyFulfilment(storedFulfilment(1, "closed", [], { deliveredAt: MARKER })).class,
    ).toBe("shipped");
    expect(
      classifyFulfilment(storedFulfilment(1, "closed", [], { trackingNumber: "T1" })).class,
    ).toBe("shipped");
    const line = quantitiesOf("closed", { deliveredAt: MARKER }).lines[0];
    expect(line?.shippedUnits).toBe(5);
    expect(line?.deliveredUnits).toBe(0);
  });

  it("tracking alone on a pre-dispatch status is NOT dispatch", () => {
    for (const status of ["tracking_assigned", "shipment_created", "confirmed"]) {
      expect(
        classifyFulfilment(storedFulfilment(1, status, [], { trackingNumber: "T1" })).class,
      ).toBe("allocated");
    }
  });

  it("cancelled without a marker releases; cancelled/closed after returned or delivery_failed ships via the marker or evidence", () => {
    expect(classifyFulfilment(storedFulfilment(1, "cancelled", [])).class).toBe("released");
    expect(
      classifyFulfilment(storedFulfilment(1, "cancelled", [], { dispatchedAt: MARKER })).class,
    ).toBe("shipped");
    // returned -> closed and delivery_failed -> closed keep dispatchedAt on the row.
    expect(classifyFulfilment(storedFulfilment(1, "closed", [], { dispatchedAt: MARKER }))).toEqual(
      { class: "shipped", warnings: [] },
    );
  });

  it("an unknown status string allocates conservatively and warns, never implies shipment", () => {
    expect(classifyFulfilment(storedFulfilment(1, "future_status", []))).toEqual({
      class: "unknown",
      warnings: ["UNKNOWN_FULFILMENT_STATUS"],
    });
    const q = quantitiesOf("future_status");
    expect(q.lines[0]?.allocatedUnits).toBe(5);
    expect(q.lines[0]?.shippedUnits).toBe(0);
    expect(q.exact).toBe(false);
    expect(deriveAggregateStatus(q)).toBe("in_progress");
  });

  it("exports the consumption classes and the exactness classification", () => {
    expect([...CONSUMPTION_CLASSES]).toEqual([
      "delivered",
      "shipped",
      "allocated",
      "released",
      "unknown",
    ]);
    expect([...EXACTNESS_INVALIDATING_WARNINGS].sort()).toEqual(
      (
        [
          "DISPATCH_MARKER_ON_NONSHIPPED_STATUS",
          "DUPLICATE_LINE_ENTRIES",
          "INVALID_ITEM_QUANTITY",
          "ITEM_REF_MISMATCH",
          "LEGACY_ITEM_AMBIGUOUS",
          "LEGACY_ITEM_ORPHAN",
          "OVER_ALLOCATED",
          "OVER_SHIPPED",
          "UNKNOWN_FULFILMENT_STATUS",
        ] satisfies QuantityWarningCode[]
      ).sort(),
    );
  });
});

describe("quantityFulfilmentOf — the aggregate bridge", () => {
  it("maps ids, status, refs, tracking and markers off a real FulfillmentOrder", () => {
    const product = ProductRef.create(productRef(1));
    if (!product.ok) throw new Error("invalid fixture");
    const item = FulfillmentItem.create(product.value, 2, {
      orderItemRef: lineRef(1),
      variantRef: variantRef(1),
    });
    if (!item.ok) throw new Error("invalid fixture");
    const order = FulfillmentOrder.create(UniqueEntityId.from(fixtureId(401)), fixtureId(9), [
      item.value,
    ]);
    expect(quantityFulfilmentOf(order)).toEqual({
      id: fixtureId(401),
      status: "created",
      items: [
        {
          productRef: productRef(1),
          quantity: 2,
          orderItemRef: lineRef(1),
          variantRef: variantRef(1),
        },
      ],
      dispatchedAt: undefined,
      deliveredAt: undefined,
      trackingNumber: undefined,
    });
  });
});

function realFulfilment(
  id: number,
  quantity: number,
  walk: (order: FulfillmentOrder) => void,
): QuantityFulfilment {
  const product = ProductRef.create(productRef(1));
  if (!product.ok) throw new Error("invalid fixture");
  const item = FulfillmentItem.create(product.value, quantity, { orderItemRef: lineRef(1) });
  if (!item.ok) throw new Error("invalid fixture");
  const order = FulfillmentOrder.create(UniqueEntityId.from(fixtureId(400 + id)), fixtureId(9), [
    item.value,
  ]);
  walk(order);
  return quantityFulfilmentOf(order);
}

const T = (n: number): Date => new Date(Date.UTC(2026, 11, 1, n));

describe("deriveAggregateStatus — aggregate table", () => {
  const status = (fulfilments: readonly QuantityFulfilment[], lines = ONE_LINE) =>
    deriveAggregateStatus(computeOrderQuantities(lines, fulfilments));

  it("no fulfilments and no lines read unfulfilled", () => {
    expect(status([])).toBe("unfulfilled");
    expect(status([], [])).toBe("unfulfilled");
    expect(status([storedFulfilment(1, "cancelled", [storedItem(1, 5, 1)])])).toBe("unfulfilled");
  });

  it("full allocation with zero shipment is in_progress (including failed work)", () => {
    expect(status([storedFulfilment(1, "created", [storedItem(1, 5, 1)])])).toBe("in_progress");
    expect(status([storedFulfilment(1, "failed", [storedItem(1, 5, 1)])])).toBe("in_progress");
    expect(status([storedFulfilment(1, "confirmed", [storedItem(1, 2, 1)])])).toBe("in_progress");
  });

  it("2 of 5 shipped is partially_fulfilled; 5 allocated unshipped stays in_progress", () => {
    expect(
      status([
        storedFulfilment(1, "shipment_dispatched", [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
      ]),
    ).toBe("partially_fulfilled");
    expect(
      status([
        storedFulfilment(1, "shipment_dispatched", [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
        storedFulfilment(2, "created", [storedItem(1, 3, 1)]),
      ]),
    ).toBe("partially_fulfilled");
  });

  it("delivered via the GENERIC transition (deliveredAt unset) is delivered by status", () => {
    const delivered = realFulfilment(1, 5, (order) => {
      order.requestReservation("e1", T(1));
      order.confirmReservation("e2", T(2));
      order.startPicking("e3", T(3));
      order.completePicking("e4", T(4));
      order.startPacking("e5", T(5));
      order.completePacking("e6", T(6));
      order.dispatch("e7", T(7));
      order.markInTransit("e8", T(8));
      order.markOutForDelivery("e9", T(9));
      order.transition("delivered", "e10", T(10));
    });
    expect(delivered.deliveredAt).toBeUndefined();
    expect(delivered.status).toBe("delivered");
    expect(status([delivered])).toBe("delivered");
  });

  it("mixed delivered + in-transit is fulfilled, not delivered", () => {
    expect(
      status([
        storedFulfilment(1, "delivered", [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
        storedFulfilment(2, "in_transit", [storedItem(1, 3, 1)], { dispatchedAt: MARKER }),
      ]),
    ).toBe("fulfilled");
  });

  it("delivered then returned then closed is fulfilled (shipped, never currently delivered)", () => {
    const walked = realFulfilment(1, 5, (order) => {
      order.requestReservation("e1", T(1));
      order.confirmReservation("e2", T(2));
      order.startPicking("e3", T(3));
      order.completePicking("e4", T(4));
      order.startPacking("e5", T(5));
      order.completePacking("e6", T(6));
      order.dispatch("e7", T(7));
      order.markInTransit("e8", T(8));
      order.markOutForDelivery("e9", T(9));
      order.markDelivered("e10", T(10));
      order.markReturned("e11", T(11));
      order.close("e12", T(12));
    });
    expect(walked.status).toBe("closed");
    expect(walked.deliveredAt).toBeDefined();
    expect(status([walked])).toBe("fulfilled");
    expect(computeOrderQuantities(ONE_LINE, [walked]).lines[0]?.deliveredUnits).toBe(0);
  });

  it("current returned / delivery_failed is shipped, not delivered, even when deliveredAt survives", () => {
    for (const current of ["returned", "delivery_failed"]) {
      const fulfilment = storedFulfilment(1, current, [storedItem(1, 5, 1)], {
        dispatchedAt: MARKER,
        deliveredAt: MARKER,
      });
      expect(status([fulfilment])).toBe("fulfilled");
    }
  });

  it("closed legacy delivery is fulfilled; legacy closed without evidence is unfulfilled", () => {
    expect(
      status([storedFulfilment(1, "closed", [storedItem(1, 5, 1)], { deliveredAt: MARKER })]),
    ).toBe("fulfilled");
    expect(status([storedFulfilment(1, "closed", [storedItem(1, 5, 1)])])).toBe("unfulfilled");
  });

  it("failed -> retry after an attempted replacement: the failed work keeps its allocation", () => {
    const failed = storedFulfilment(1, "failed", [storedItem(1, 5, 1)]);
    const q = computeOrderQuantities(ONE_LINE, [failed]);
    expect(q.lines[0]?.remainingToAllocate).toBe(0);
    expect(checkAllocation(q, wholeOrderRequest(ONE_LINE), { partialEnabled: true })?.code).toBe(
      "OVER_FULFILLMENT",
    );
    // Once cancelled the replacement fits again.
    const cancelled = storedFulfilment(1, "cancelled", [storedItem(1, 5, 1)]);
    const afterCancel = computeOrderQuantities(ONE_LINE, [cancelled]);
    expect(
      checkAllocation(afterCancel, wholeOrderRequest(ONE_LINE), { partialEnabled: true }),
    ).toBeNull();
  });

  it("cancelled -> closed, and returned/delivery_failed -> closed keep their consumption", () => {
    expect(status([storedFulfilment(1, "closed", [storedItem(1, 5, 1)])])).toBe("unfulfilled");
    expect(
      status([storedFulfilment(1, "closed", [storedItem(1, 5, 1)], { dispatchedAt: MARKER })]),
    ).toBe("fulfilled");
  });

  it("non-exact data never reads fulfilled/delivered", () => {
    // Legacy ref-less item on a product with two lines: ambiguous, fully shipped quantity.
    const lines = [orderLine(1, 1, 3, 1), orderLine(2, 1, 2, 2)];
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "delivered", [storedItem(1, 5)], { dispatchedAt: MARKER }),
    ]);
    expect(q.exact).toBe(false);
    expect(deriveAggregateStatus(q)).toBe("partially_fulfilled");
    expect(q.warnings.map((w) => w.code)).toContain("LEGACY_ITEM_AMBIGUOUS");
  });

  it("over-shipped 6-of-5 is anomalous and reads partially_fulfilled (never fulfilled)", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(1, "shipment_dispatched", [storedItem(1, 6, 1)], { dispatchedAt: MARKER }),
    ]);
    expect(q.lines[0]).toMatchObject({
      state: "anomalous",
      shippedUnits: 6,
      allocatedUnits: 6,
      remainingToAllocate: 0,
    });
    expect(q.warnings.map((w) => w.code).sort()).toEqual(["OVER_ALLOCATED", "OVER_SHIPPED"]);
    expect(deriveAggregateStatus(q)).toBe("partially_fulfilled");
  });

  it("anomalies on a zero-shipped order read in_progress / unfulfilled, never complete", () => {
    expect(
      deriveAggregateStatus(
        computeOrderQuantities(ONE_LINE, [storedFulfilment(1, "created", [storedItem(1, 6, 1)])]),
      ),
    ).toBe("in_progress");
  });
});

describe("computeOrderQuantities — legacy resolution", () => {
  it("same product, different variants: a variant-bearing legacy item resolves to its own line", () => {
    const lines = [orderLine(1, 1, 3, 1), orderLine(2, 1, 2, 2)];
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "confirmed", [storedItem(1, 2, undefined, 2)]),
    ]);
    expect(q.exact).toBe(true);
    expect(q.lines.map((l) => [l.allocatedUnits, l.remainingToAllocate])).toEqual([
      [0, 3],
      [2, 0],
    ]);
  });

  it("missing variant with an untracked sibling line is ambiguous, not 'variant null'", () => {
    const lines = [orderLine(1, 1, 3, 1), orderLine(2, 1, 2)];
    const q = computeOrderQuantities(lines, [storedFulfilment(1, "confirmed", [storedItem(1, 1)])]);
    expect(q.blockedProductRefs).toEqual([productRef(1)]);
    expect(q.lines.every((l) => l.state === "unknown" && l.allocatedUnits === null)).toBe(true);
    expect(q.totals).toMatchObject({
      allocatedUnits: null,
      shippedUnits: null,
      remainingToAllocate: null,
      knownRemainingToAllocate: 0,
    });
  });

  it("duplicate same-variant order lines: ref-less is ambiguous, ref-bearing is exact", () => {
    const lines = [orderLine(1, 1, 3, 1), orderLine(2, 1, 2, 1)];
    expect(
      computeOrderQuantities(lines, [
        storedFulfilment(1, "created", [storedItem(1, 1, undefined, 1)]),
      ]).warnings.map((w) => w.code),
    ).toEqual(["LEGACY_ITEM_AMBIGUOUS"]);
    const exact = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 1, 2, 1)]),
    ]);
    expect(exact.exact).toBe(true);
    expect(exact.lines[1]?.allocatedUnits).toBe(1);
  });

  it("a ref-less item with a unique candidate resolves read-only (no rewrite) and stays exact", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(1, "created", [storedItem(1, 3)]),
    ]);
    expect(q.exact).toBe(true);
    expect(q.lines[0]).toMatchObject({ allocatedUnits: 3, remainingToAllocate: 2 });
  });

  it("unknown product / unknown ref are orphans and block the product, other products stay usable", () => {
    const lines = [orderLine(1, 1, 5), orderLine(2, 2, 4)];
    const orphanProduct = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(7, 1)]),
    ]);
    expect(orphanProduct.warnings.map((w) => w.code)).toEqual(["LEGACY_ITEM_ORPHAN"]);
    expect(orphanProduct.blockedProductRefs).toEqual([productRef(7)]);
    expect(orphanProduct.lines.every((l) => l.state === "exact")).toBe(true);
    expect(orphanProduct.exact).toBe(false);

    const orphanRef = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 1, 99)]),
    ]);
    expect(orphanRef.warnings.map((w) => w.code)).toEqual(["LEGACY_ITEM_ORPHAN"]);
    expect(orphanRef.lines.map((l) => l.state)).toEqual(["unknown", "exact"]);
    // The unaffected product 2 stays allocatable.
    expect(
      checkAllocation(
        orphanRef,
        [{ orderItemRef: lineRef(2), productRef: productRef(2), variantRef: null, quantity: 4 }],
        { partialEnabled: true },
      ),
    ).toBeNull();
    expect(
      checkAllocation(
        orphanRef,
        [{ orderItemRef: lineRef(1), productRef: productRef(1), variantRef: null, quantity: 1 }],
        { partialEnabled: true },
      )?.code,
    ).toBe("LEGACY_FULFILMENT_AMBIGUOUS");
  });

  it("a stored ref that disagrees with its line is a mismatch: no product-only fallback", () => {
    const lines = [orderLine(1, 1, 5), orderLine(2, 2, 4)];
    const wrongProduct = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(2, 1, 1)]),
    ]);
    expect(wrongProduct.warnings.map((w) => w.code)).toEqual(["ITEM_REF_MISMATCH"]);
    expect(wrongProduct.lines.map((l) => l.state)).toEqual(["unknown", "unknown"]);
    const wrongVariant = computeOrderQuantities(
      [orderLine(1, 1, 5, 1)],
      [storedFulfilment(1, "created", [storedItem(1, 1, 1, 2)])],
    );
    expect(wrongVariant.warnings.map((w) => w.code)).toEqual(["ITEM_REF_MISMATCH"]);
    expect(wrongVariant.lines[0]?.state).toBe("unknown");
  });

  it("an ambiguous legacy partial shipment reads partially_fulfilled + warning, never fulfilled", () => {
    const lines = [orderLine(1, 1, 3, 1), orderLine(2, 1, 2, 2)];
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "shipment_dispatched", [storedItem(1, 5)], { dispatchedAt: MARKER }),
    ]);
    expect(deriveAggregateStatus(q)).toBe("partially_fulfilled");
    expect(q.warnings.map((w) => w.code)).toEqual(["LEGACY_ITEM_AMBIGUOUS"]);
    expect(createAvailability(q, { orderOpen: true, partialEnabled: true })).toEqual({
      allowed: false,
      reason: "LEGACY_FULFILMENT_AMBIGUOUS",
    });
  });

  it("legacy over-shipment keeps raw counts, is anomalous with remaining 0, and refuses new allocation", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(1, "delivered", [storedItem(1, 4, 1)], { dispatchedAt: MARKER }),
      storedFulfilment(2, "in_transit", [storedItem(1, 3, 1)], { dispatchedAt: MARKER }),
    ]);
    expect(q.lines[0]).toMatchObject({ shippedUnits: 7, deliveredUnits: 4, state: "anomalous" });
    expect(
      checkAllocation(
        q,
        [{ orderItemRef: lineRef(1), productRef: productRef(1), variantRef: null, quantity: 1 }],
        { partialEnabled: true },
      )?.code,
    ).toBe("OVER_FULFILLMENT");
  });

  it("duplicate entries inside one fulfilment are summed and warned", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(1, "created", [storedItem(1, 2, 1), storedItem(1, 1)]),
    ]);
    expect(q.lines[0]?.allocatedUnits).toBe(3);
    expect(q.warnings.map((w) => w.code)).toEqual(["DUPLICATE_LINE_ENTRIES"]);
    expect(q.exact).toBe(false);
  });

  it("invalid stored quantities are counted, not subtracted or crashed on", () => {
    const bad = [0, -1, 2.5, 2 ** 53, Number.NaN, "3" as unknown as number];
    for (const quantity of bad) {
      const q = computeOrderQuantities(ONE_LINE, [
        storedFulfilment(1, "created", [storedItem(1, quantity, 1), storedItem(1, 2, 1)]),
      ]);
      expect(q.warnings.map((w) => w.code)).toContain("INVALID_ITEM_QUANTITY");
      expect(q.lines[0]?.allocatedUnits).toBe(2);
      expect(q.exact).toBe(false);
    }
    // 2147483648 (> int4) and 3.0 are valid accounting quantities.
    const huge = computeOrderQuantities(
      [orderLine(1, 1, 2147483648)],
      [storedFulfilment(1, "created", [storedItem(1, 2147483648, 1)])],
    );
    expect(huge.exact).toBe(true);
    expect(huge.lines[0]?.allocatedUnits).toBe(2147483648);
    expect(
      computeOrderQuantities(ONE_LINE, [storedFulfilment(1, "created", [storedItem(1, 3.0, 1)])])
        .exact,
    ).toBe(true);
  });

  it("released fulfilments are ignored by resolution (no warnings from cancelled junk)", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(1, "cancelled", [storedItem(9, 1), storedItem(1, 0, 99)]),
    ]);
    expect(q.warnings).toEqual([]);
    expect(q.exact).toBe(true);
  });

  it("returns ids per class in input order", () => {
    const q = computeOrderQuantities(ONE_LINE, [
      storedFulfilment(3, "created", [storedItem(1, 1, 1)]),
      storedFulfilment(1, "delivered", [storedItem(1, 1, 1)]),
      storedFulfilment(2, "cancelled", [storedItem(1, 1, 1)]),
    ]);
    expect(q.consumingIds).toEqual([fixtureId(403), fixtureId(401)]);
    expect(q.allocatedIds).toEqual([fixtureId(403)]);
    expect(q.shippedIds).toEqual([fixtureId(401)]);
    expect(q.perFulfilment.get(fixtureId(402))?.class).toBe("released");
  });
});

describe("canonicaliseRequest", () => {
  const lines = [orderLine(1, 1, 5, 1), orderLine(2, 2, 3), orderLine(3, 2, 4, 3)];

  it("ref-less unique product resolves and persists the ORDER's variant", () => {
    const result = canonicaliseRequest(lines, [{ productRef: productRef(1), quantity: 2 }]);
    expect(result).toEqual({
      ok: true,
      lines: [
        {
          orderItemRef: lineRef(1),
          productRef: productRef(1),
          variantRef: variantRef(1),
          quantity: 2,
        },
      ],
    });
  });

  it("ref-less ambiguous (two lines of the product) is a field error asking for orderItemRef", () => {
    const result = canonicaliseRequest(lines, [{ productRef: productRef(2), quantity: 1 }]);
    expect(result).toEqual({
      ok: false,
      errors: [
        {
          field: "items[0].productRef",
          message: "matches more than one line of this order; send orderItemRef",
        },
      ],
    });
  });

  it("a supplied variant filters candidates (variant-only resolves uniquely)", () => {
    const result = canonicaliseRequest(lines, [
      { productRef: productRef(2), quantity: 1, variantRef: variantRef(3) },
    ]);
    expect(result).toMatchObject({ ok: true, lines: [{ orderItemRef: lineRef(3), quantity: 1 }] });
    expect(
      canonicaliseRequest(lines, [
        { productRef: productRef(2), quantity: 1, variantRef: variantRef(9) },
      ]),
    ).toEqual({
      ok: false,
      errors: [{ field: "items[0].variantRef", message: "does not match a line of this order" }],
    });
  });

  it("unknown product, unknown ref, wrong product and wrong variant are field errors", () => {
    expect(canonicaliseRequest(lines, [{ productRef: productRef(9), quantity: 1 }])).toEqual({
      ok: false,
      errors: [{ field: "items[0].productRef", message: "does not match a line of this order" }],
    });
    const result = canonicaliseRequest(lines, [
      { productRef: productRef(1), quantity: 1, orderItemRef: lineRef(9) },
      { productRef: productRef(2), quantity: 1, orderItemRef: lineRef(1) },
      {
        productRef: productRef(1),
        quantity: 1,
        orderItemRef: lineRef(1),
        variantRef: variantRef(9),
      },
    ]);
    expect(result).toEqual({
      ok: false,
      errors: [
        { field: "items[0].orderItemRef", message: "does not match a line of this order" },
        { field: "items[1].productRef", message: "does not match the product of this order line" },
        { field: "items[2].variantRef", message: "does not match the variant of this order line" },
      ],
    });
  });

  it("duplicate entries of one line are summed into ONE entry in first-occurrence order", () => {
    const result = canonicaliseRequest(lines, [
      { productRef: productRef(2), quantity: 1, orderItemRef: lineRef(3) },
      { productRef: productRef(1), quantity: 2, orderItemRef: lineRef(1) },
      { productRef: productRef(2), quantity: 3, orderItemRef: lineRef(3) },
    ]);
    expect(result).toEqual({
      ok: true,
      lines: [
        {
          orderItemRef: lineRef(3),
          productRef: productRef(2),
          variantRef: variantRef(3),
          quantity: 4,
        },
        {
          orderItemRef: lineRef(1),
          productRef: productRef(1),
          variantRef: variantRef(1),
          quantity: 2,
        },
      ],
    });
  });

  it("duplicate entries whose sum exceeds capacity are OVER_FULFILLMENT at the capacity check", () => {
    const one = [orderLine(1, 1, 5)];
    const canonical = canonicaliseRequest(one, [
      { productRef: productRef(1), quantity: 3, orderItemRef: lineRef(1) },
      { productRef: productRef(1), quantity: 3, orderItemRef: lineRef(1) },
    ]);
    expect(canonical.ok).toBe(true);
    if (!canonical.ok) return;
    expect(canonical.lines).toHaveLength(1);
    expect(
      checkAllocation(computeOrderQuantities(one, []), canonical.lines, { partialEnabled: true })
        ?.code,
    ).toBe("OVER_FULFILLMENT");
  });

  it("zero, negative and fractional quantities are field errors; an empty request is ok:true with no lines", () => {
    for (const quantity of [0, -1, 1.5, Number.NaN]) {
      expect(canonicaliseRequest(lines, [{ productRef: productRef(1), quantity }])).toEqual({
        ok: false,
        errors: [{ field: "items[0].quantity", message: "must be a positive integer" }],
      });
    }
    expect(canonicaliseRequest(lines, [])).toEqual({ ok: true, lines: [] });
  });

  it("refuses a duplicate-entry sum that is not a safe integer", () => {
    const result = canonicaliseRequest(
      [orderLine(1, 1, 5)],
      [
        { productRef: productRef(1), quantity: Number.MAX_SAFE_INTEGER, orderItemRef: lineRef(1) },
        { productRef: productRef(1), quantity: 2, orderItemRef: lineRef(1) },
      ],
    );
    expect(result).toEqual({
      ok: false,
      errors: [{ field: "items[1].quantity", message: "is too large" }],
    });
  });

  it("trims refs and treats blank refs as absent", () => {
    const result = canonicaliseRequest(lines, [
      {
        productRef: productRef(1),
        quantity: 1,
        orderItemRef: `  ${lineRef(1)} `,
        variantRef: "  ",
      },
    ]);
    expect(result).toMatchObject({ ok: true, lines: [{ orderItemRef: lineRef(1) }] });
  });
});

describe("checkAllocation — order of checks", () => {
  const lines = [orderLine(1, 1, 5), orderLine(2, 2, 3)];
  const req = (line: number, product: number, quantity: number) => ({
    orderItemRef: lineRef(line),
    productRef: productRef(product),
    variantRef: null,
    quantity,
  });

  it("exact capacity passes; one over refuses with the remaining count", () => {
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
    ]);
    expect(checkAllocation(q, [req(1, 1, 3)], { partialEnabled: true })).toBeNull();
    const over = checkAllocation(q, [req(1, 1, 4)], { partialEnabled: true });
    expect(over).toMatchObject({
      code: "OVER_FULFILLMENT",
      lines: [{ orderItemRef: lineRef(1), requested: 4, remaining: 3 }],
    });
    expect(over?.text).not.toMatch(/[0-9a-f]{8}-/);
  });

  it("blocked product wins over capacity, capacity wins over the disabled rule", () => {
    const blocked = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 1, 99)]),
    ]);
    expect(checkAllocation(blocked, [req(1, 1, 99)], { partialEnabled: false })?.code).toBe(
      "LEGACY_FULFILMENT_AMBIGUOUS",
    );
    const full = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 5, 1), storedItem(2, 3, 2)]),
    ]);
    expect(checkAllocation(full, [req(1, 1, 1)], { partialEnabled: false })?.code).toBe(
      "OVER_FULFILLMENT",
    );
  });

  it("flag off + an existing consuming fulfilment => PARTIAL_FULFILLMENT_DISABLED only when it fits", () => {
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
    ]);
    expect(checkAllocation(q, [req(1, 1, 1)], { partialEnabled: false })?.code).toBe(
      "PARTIAL_FULFILLMENT_DISABLED",
    );
    expect(checkAllocation(q, [req(1, 1, 1)], { partialEnabled: true })).toBeNull();
    // Cancelled / closed-never-shipped history does not count as consuming.
    const history = computeOrderQuantities(lines, [
      storedFulfilment(1, "cancelled", [storedItem(1, 2, 1)]),
      storedFulfilment(2, "closed", [storedItem(1, 2, 1)]),
    ]);
    expect(checkAllocation(history, [req(1, 1, 5)], { partialEnabled: false })).toBeNull();
  });

  it("flag-off sequence on a quantity-5 line: create 2 ok, then 1 DISABLED, then 5 OVER_FULFILLMENT", () => {
    const one = [orderLine(1, 1, 5)];
    const before = computeOrderQuantities(one, []);
    expect(checkAllocation(before, [req(1, 1, 2)], { partialEnabled: false })).toBeNull();
    const after = computeOrderQuantities(one, [
      storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
    ]);
    expect(checkAllocation(after, [req(1, 1, 1)], { partialEnabled: false })?.code).toBe(
      "PARTIAL_FULFILLMENT_DISABLED",
    );
    expect(checkAllocation(after, [req(1, 1, 5)], { partialEnabled: false })?.code).toBe(
      "OVER_FULFILLMENT",
    );
    // A first WHOLE create then any positive request is OVER_FULFILLMENT, not DISABLED.
    const whole = computeOrderQuantities(one, [
      storedFulfilment(1, "created", [storedItem(1, 5, 1)]),
    ]);
    expect(checkAllocation(whole, [req(1, 1, 1)], { partialEnabled: false })?.code).toBe(
      "OVER_FULFILLMENT",
    );
  });

  it("a request line the order does not hold is refused as over-capacity, not crashed on", () => {
    const q = computeOrderQuantities(lines, []);
    const refusal = checkAllocation(q, [req(9, 1, 1)], { partialEnabled: true });
    expect(refusal).toMatchObject({ code: "OVER_FULFILLMENT", lines: [{ remaining: null }] });
  });
});

describe("createAvailability", () => {
  const lines = [orderLine(1, 1, 5), orderLine(2, 2, 3)];

  it("closed order first; then nothing remaining; then ambiguous; then the flag", () => {
    const empty = computeOrderQuantities(lines, []);
    expect(createAvailability(empty, { orderOpen: false, partialEnabled: true })).toEqual({
      allowed: false,
      reason: "ORDER_NOT_OPEN",
    });
    expect(createAvailability(empty, { orderOpen: true, partialEnabled: false })).toEqual({
      allowed: true,
      reason: null,
    });
    const full = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 5, 1), storedItem(2, 3, 2)]),
    ]);
    expect(createAvailability(full, { orderOpen: true, partialEnabled: true })).toEqual({
      allowed: false,
      reason: "NOTHING_REMAINING",
    });
    const some = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
    ]);
    expect(createAvailability(some, { orderOpen: true, partialEnabled: false })).toEqual({
      allowed: false,
      reason: "PARTIAL_FULFILLMENT_DISABLED",
    });
    expect(createAvailability(some, { orderOpen: true, partialEnabled: true }).allowed).toBe(true);
  });

  it("a blocked product alone does not forbid creating the other product, and all-blocked is LEGACY", () => {
    const partlyBlocked = computeOrderQuantities(lines, [
      storedFulfilment(1, "created", [storedItem(1, 1, 99)]),
    ]);
    expect(
      createAvailability(partlyBlocked, { orderOpen: true, partialEnabled: true }).allowed,
    ).toBe(true);
    const allBlocked = computeOrderQuantities(
      [orderLine(1, 1, 5)],
      [storedFulfilment(1, "created", [storedItem(1, 1, 99)])],
    );
    expect(createAvailability(allBlocked, { orderOpen: true, partialEnabled: true })).toEqual({
      allowed: false,
      reason: "LEGACY_FULFILMENT_AMBIGUOUS",
    });
  });
});

describe("carrierAvailability — whole-order only", () => {
  const lines = [orderLine(1, 1, 5), orderLine(2, 2, 3)];
  const whole = (n: number, status: string, extra = {}) =>
    storedFulfilment(n, status, [storedItem(1, 5, 1), storedItem(2, 3, 2)], extra);
  const verdict = (fulfilments: readonly QuantityFulfilment[], orderOpen = true) =>
    carrierAvailability(computeOrderQuantities(lines, fulfilments), lines, fulfilments, {
      orderOpen,
    });

  it("no consuming fulfilment: a full target will be created", () => {
    expect(verdict([])).toEqual({
      allowed: true,
      reason: null,
      targetFulfillmentId: null,
      createsTarget: true,
    });
  });

  it("one whole-order target in any carrier-capable status (incl. failed) is eligible", () => {
    for (const status of [
      "created",
      "failed",
      "reservation_requested",
      "confirmed",
      "picking_started",
      "picking_completed",
      "packing_started",
      "packing_completed",
      "shipment_created",
      "tracking_assigned",
    ]) {
      expect(verdict([whole(1, status)])).toEqual({
        allowed: true,
        reason: null,
        targetFulfillmentId: fixtureId(401),
        createsTarget: false,
      });
    }
  });

  it("cancelled / closed never-shipped history coexists with one full target", () => {
    const result = verdict([
      storedFulfilment(1, "cancelled", [storedItem(1, 2, 1)]),
      storedFulfilment(2, "closed", [storedItem(1, 5, 1)]),
      whole(3, "confirmed"),
    ]);
    expect(result).toMatchObject({ allowed: true, targetFulfillmentId: fixtureId(403) });
  });

  it("a remainder-only target after a dispatched or returned partial is CARRIER_PARTIAL_UNSUPPORTED", () => {
    for (const shipped of ["shipment_dispatched", "returned"]) {
      const result = verdict([
        storedFulfilment(1, shipped, [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
        storedFulfilment(2, "created", [storedItem(1, 3, 1), storedItem(2, 3, 2)]),
      ]);
      expect(result).toEqual({
        allowed: false,
        reason: "CARRIER_PARTIAL_UNSUPPORTED",
        targetFulfillmentId: null,
        createsTarget: false,
      });
    }
  });

  it("two pre-dispatch partials, a single partial target, or any shipped unit are refused", () => {
    expect(
      verdict([
        storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
        storedFulfilment(2, "created", [storedItem(1, 3, 1), storedItem(2, 3, 2)]),
      ]).reason,
    ).toBe("CARRIER_PARTIAL_UNSUPPORTED");
    expect(verdict([storedFulfilment(1, "created", [storedItem(1, 2, 1)])]).reason).toBe(
      "CARRIER_PARTIAL_UNSUPPORTED",
    );
    expect(verdict([whole(1, "shipment_dispatched", { dispatchedAt: MARKER })]).reason).toBe(
      "CARRIER_PARTIAL_UNSUPPORTED",
    );
  });

  it("a target missing a line or short on one is not whole-order", () => {
    expect(verdict([storedFulfilment(1, "created", [storedItem(1, 5, 1)])]).reason).toBe(
      "CARRIER_PARTIAL_UNSUPPORTED",
    );
    expect(
      verdict([storedFulfilment(1, "created", [storedItem(1, 5, 1), storedItem(2, 2, 2)])]).reason,
    ).toBe("CARRIER_PARTIAL_UNSUPPORTED");
  });

  it("not-open, blocked legacy data and an empty order are refused with their own reason", () => {
    expect(verdict([], false).reason).toBe("ORDER_NOT_OPEN");
    expect(verdict([storedFulfilment(1, "created", [storedItem(1, 1, 99)])]).reason).toBe(
      "LEGACY_FULFILMENT_AMBIGUOUS",
    );
    expect(
      carrierAvailability(computeOrderQuantities([], []), [], [], { orderOpen: true }).reason,
    ).toBe("NOTHING_REMAINING");
  });
});

describe("request builders", () => {
  it("wholeOrderRequest covers every line at full quantity", () => {
    const lines: QuantityOrderLine[] = [orderLine(1, 1, 5, 1), orderLine(2, 2, 3)];
    expect(wholeOrderRequest(lines)).toEqual([
      {
        orderItemRef: lineRef(1),
        productRef: productRef(1),
        variantRef: variantRef(1),
        quantity: 5,
      },
      { orderItemRef: lineRef(2), productRef: productRef(2), variantRef: null, quantity: 3 },
    ]);
  });

  it("remainingRequest is the positive remainder of EXACT lines only", () => {
    const lines = [orderLine(1, 1, 5), orderLine(2, 2, 3), orderLine(3, 3, 4), orderLine(4, 4, 2)];
    const q = computeOrderQuantities(lines, [
      storedFulfilment(1, "shipment_dispatched", [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
      storedFulfilment(2, "created", [storedItem(2, 3, 2)]),
      storedFulfilment(3, "created", [storedItem(3, 9, 3)]),
      storedFulfilment(4, "created", [storedItem(8, 1, 77)]),
    ]);
    // line 1 -> remainder 3; line 2 fully allocated; line 3 anomalous (9 of 4); line 4 untouched.
    expect(remainingRequest(q).map((l) => [l.orderItemRef, l.quantity])).toEqual([
      [lineRef(1), 3],
      [lineRef(4), 2],
    ]);
  });
});

describe("computeOrderQuantities — properties", () => {
  /** Small deterministic PRNG so failures reproduce. */
  function prng(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) % 4294967296;
      return s / 4294967296;
    };
  }
  const lines = [orderLine(1, 1, 5), orderLine(2, 2, 4), orderLine(3, 3, 3)];
  const randomFulfilments = (rand: () => number): QuantityFulfilment[] => {
    const count = Math.floor(rand() * 5);
    return Array.from({ length: count }, (_, i) => {
      const status = ALL_STATUSES[Math.floor(rand() * ALL_STATUSES.length)] as string;
      const items = Array.from({ length: 1 + Math.floor(rand() * 3) }, () => {
        const n = 1 + Math.floor(rand() * 3);
        return storedItem(n, 1 + Math.floor(rand() * 3), n);
      });
      return storedFulfilment(i + 1, status, items);
    });
  };

  it("allocated = shipped + allocatedUnshipped and remaining = max(0, ordered - allocated), order independent", () => {
    const rand = prng(20261213);
    for (let run = 0; run < 400; run += 1) {
      const fulfilments = randomFulfilments(rand);
      const q = computeOrderQuantities(lines, fulfilments);
      for (const line of q.lines) {
        expect(line.allocatedUnits).toBe(
          (line.shippedUnits ?? 0) + (line.allocatedUnshippedUnits ?? 0),
        );
        expect(line.remainingToAllocate).toBe(
          Math.max(0, line.orderedUnits - (line.allocatedUnits ?? 0)),
        );
        expect(line.deliveredUnits ?? 0).toBeLessThanOrEqual(line.shippedUnits ?? 0);
      }
      const reversed = computeOrderQuantities(lines, [...fulfilments].reverse());
      expect(reversed.lines).toEqual(q.lines);
      expect(reversed.totals).toEqual(q.totals);
      expect(reversed.exact).toBe(q.exact);
      expect(deriveAggregateStatus(reversed)).toBe(deriveAggregateStatus(q));
    }
  });

  it("on attributable, within-capacity data adding a shipped unit never lowers the status", () => {
    const rank: Record<AggregateFulfilmentStatus, number> = {
      unfulfilled: 0,
      in_progress: 1,
      partially_fulfilled: 2,
      fulfilled: 3,
      delivered: 4,
    };
    // Shipping an existing allocation never lowers it (units stay within capacity by construction).
    for (const target of ["shipment_dispatched", "in_transit", "out_for_delivery", "delivered"]) {
      const before = deriveAggregateStatus(
        computeOrderQuantities(ONE_LINE, [
          storedFulfilment(1, "created", [storedItem(1, 2, 1)]),
          storedFulfilment(2, "created", [storedItem(1, 3, 1)]),
        ]),
      );
      const after = deriveAggregateStatus(
        computeOrderQuantities(ONE_LINE, [
          storedFulfilment(1, target, [storedItem(1, 2, 1)], { dispatchedAt: MARKER }),
          storedFulfilment(2, "created", [storedItem(1, 3, 1)]),
        ]),
      );
      expect(rank[after]).toBeGreaterThanOrEqual(rank[before]);
    }
  });
});
