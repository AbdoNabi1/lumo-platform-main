import { describe, expect, it } from "vitest";
import { BusinessRuleError, ProductRef, UniqueEntityId } from "@platform/domain";
import { InventoryItem } from "./inventory-item";
import { InventoryAdjusted } from "./events/inventory-adjusted.event";
import { Quantity } from "./value-objects/quantity";
import { WarehouseId } from "./value-objects/warehouse-id";

function qty(value: number): Quantity {
  const result = Quantity.create(value);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function item(): InventoryItem {
  const product = ProductRef.create("product-1");
  const warehouse = WarehouseId.create("wh-1");
  if (!product.ok || !warehouse.ok) throw new Error("invalid fixture");
  return InventoryItem.create(UniqueEntityId.from("item-1"), product.value, warehouse.value);
}

describe("InventoryItem", () => {
  it("receives stock and emits inventory.adjusted (received)", () => {
    const inventory = item();
    inventory.receive(qty(10), "evt-1", new Date(0));

    expect(inventory.stockLevel.onHand).toBe(10);
    const events = inventory.pullDomainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe("inventory.adjusted");
  });

  it("reserves and releases, tracking available stock", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(4), "order-1", "e2", new Date(0));
    expect(inventory.stockLevel.available).toBe(6);

    inventory.releaseReservation("res-1", "e3", new Date(0));
    expect(inventory.stockLevel.available).toBe(10);
  });

  it("commits a partial reservation without changing available stock", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
    inventory.pullDomainEvents();

    inventory.commitReservationQuantity("res-1", 1, "e3", new Date(0));

    expect(inventory.stockLevel.onHand).toBe(9);
    expect(inventory.stockLevel.reserved).toBe(4);
    expect(inventory.stockLevel.available).toBe(5);
    expect(inventory.reservations[0]?.id.toString()).toBe("res-1");
    expect(inventory.reservations[0]?.reference).toBe("order-1");
    expect(inventory.reservations[0]?.quantity.value).toBe(4);
    const events = inventory.pullDomainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toBeInstanceOf(InventoryAdjusted);
    expect((events[0] as InventoryAdjusted).data.reason).toBe("committed");
  });

  it.each([6, 0, -1, 1.5, Number.NaN])(
    "rejects invalid commit quantity %s without mutation",
    (amount) => {
      const inventory = item();
      inventory.receive(qty(10), "e1", new Date(0));
      inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
      inventory.pullDomainEvents();
      expect(() => inventory.commitReservationQuantity("res-1", amount, "e3", new Date(0))).toThrow(
        BusinessRuleError,
      );
      expect(inventory.stockLevel.onHand).toBe(10);
      expect(inventory.stockLevel.reserved).toBe(5);
      expect(inventory.reservations[0]?.quantity.value).toBe(5);
      expect(inventory.pullDomainEvents()).toHaveLength(0);
    },
  );

  it("consumes the same reservation in two partial commits", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
    inventory.pullDomainEvents();
    inventory.commitReservationQuantity("res-1", 2, "e3", new Date(0));
    inventory.commitReservationQuantity("res-1", 3, "e4", new Date(0));
    expect(inventory.stockLevel.onHand).toBe(5);
    expect(inventory.stockLevel.reserved).toBe(0);
    expect(inventory.reservations).toHaveLength(0);
    expect(inventory.pullDomainEvents()).toHaveLength(2);
    expect(() => inventory.commitReservationQuantity("res-1", 1, "e5", new Date(0))).toThrow(
      "Reservation not found",
    );
    expect(inventory.pullDomainEvents()).toHaveLength(0);
  });

  it("committing 5 of a 5-unit reservation is identical to commitReservation", () => {
    function reserved(): InventoryItem {
      const inventory = item();
      inventory.receive(qty(10), "e1", new Date(0));
      inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
      inventory.reserve(UniqueEntityId.from("res-2"), qty(2), "order-2", "e3", new Date(0));
      inventory.pullDomainEvents();
      return inventory;
    }
    const whole = reserved();
    whole.commitReservation("res-1", "e4", new Date(0));
    const partial = reserved();
    partial.commitReservationQuantity("res-1", 5, "e4", new Date(0));

    expect(partial.stockLevel.onHand).toBe(whole.stockLevel.onHand);
    expect(partial.stockLevel.reserved).toBe(whole.stockLevel.reserved);
    expect(partial.stockLevel.available).toBe(whole.stockLevel.available);
    expect(partial.stockLevel.onHand).toBe(5);
    expect(
      partial.reservations.map((r) => [r.id.toString(), r.quantity.value, r.reference]),
    ).toEqual(whole.reservations.map((r) => [r.id.toString(), r.quantity.value, r.reference]));
    expect(partial.reservations.map((r) => r.id.toString())).toEqual(["res-2"]);
    const wholeEvents = whole.pullDomainEvents() as InventoryAdjusted[];
    const partialEvents = partial.pullDomainEvents() as InventoryAdjusted[];
    expect(partialEvents).toHaveLength(1);
    expect(partialEvents.map((e) => e.data)).toEqual(wholeEvents.map((e) => e.data));
  });

  it("a partial commit leaves every other reservation untouched and keeps the remainder's position", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(3), "order-1", "e2", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-2"), qty(4), "order-2", "e3", new Date(0));
    inventory.pullDomainEvents();

    inventory.commitReservationQuantity("res-1", 2, "e4", new Date(0));

    expect(
      inventory.reservations.map((r) => [r.id.toString(), r.quantity.value, r.reference]),
    ).toEqual([
      ["res-1", 1, "order-1"],
      ["res-2", 4, "order-2"],
    ]);
    expect(inventory.stockLevel.onHand).toBe(8);
    expect(inventory.stockLevel.reserved).toBe(5);
    expect(inventory.stockLevel.available).toBe(3);
  });

  it("releases part of a reservation: the units are for sale again and the rest stays held", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-2"), qty(1), "order-2", "e3", new Date(0));
    inventory.pullDomainEvents();

    inventory.releaseReservationQuantity("res-1", 2, "e4", new Date(0));

    const { onHand, reserved, available } = inventory.stockLevel;
    expect([onHand, reserved, available]).toEqual([10, 4, 6]);
    expect(
      inventory.reservations.map((r) => [r.id.toString(), r.quantity.value, r.reference]),
    ).toEqual([
      ["res-1", 3, "order-1"],
      ["res-2", 1, "order-2"],
    ]);
    const events = inventory.pullDomainEvents() as InventoryAdjusted[];
    expect(events.map((event) => event.data.reason)).toEqual(["released"]);

    inventory.releaseReservationQuantity("res-1", 3, "e5", new Date(0));
    expect(inventory.reservations.map((r) => r.id.toString())).toEqual(["res-2"]);
    expect(inventory.stockLevel.available).toBe(9);
  });

  it.each([6, 0, -1, 1.5, Number.NaN])(
    "rejects releasing %s units of a 5-unit reservation without mutation",
    (amount) => {
      const inventory = item();
      inventory.receive(qty(10), "e1", new Date(0));
      inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
      inventory.pullDomainEvents();
      expect(() =>
        inventory.releaseReservationQuantity("res-1", amount, "e3", new Date(0)),
      ).toThrow(BusinessRuleError);
      expect(inventory.stockLevel.reserved).toBe(5);
      expect(inventory.reservations[0]?.quantity.value).toBe(5);
      expect(inventory.pullDomainEvents()).toHaveLength(0);
    },
  );

  it("rejects an unknown reservation id without mutation or events", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(5), "order-1", "e2", new Date(0));
    inventory.pullDomainEvents();

    expect(() => inventory.commitReservationQuantity("nope", 1, "e3", new Date(0))).toThrow(
      "Reservation not found",
    );
    expect(inventory.stockLevel.onHand).toBe(10);
    expect(inventory.stockLevel.reserved).toBe(5);
    expect(inventory.reservations).toHaveLength(1);
    expect(inventory.pullDomainEvents()).toHaveLength(0);
  });

  it("rejects committing more than the reservation holds even when onHand would allow it", () => {
    const inventory = item();
    inventory.receive(qty(10), "e1", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-1"), qty(2), "order-1", "e2", new Date(0));
    inventory.reserve(UniqueEntityId.from("res-2"), qty(6), "order-2", "e3", new Date(0));
    inventory.pullDomainEvents();

    expect(() => inventory.commitReservationQuantity("res-1", 3, "e4", new Date(0))).toThrow(
      "Cannot commit more than the reservation holds",
    );
    expect(inventory.stockLevel.reserved).toBe(8);
    expect(inventory.reservations[0]?.quantity.value).toBe(2);
    expect(inventory.pullDomainEvents()).toHaveLength(0);
  });

  it("rejects reserving more than available", () => {
    const inventory = item();
    inventory.receive(qty(3), "e1", new Date(0));
    expect(() =>
      inventory.reserve(UniqueEntityId.from("res-2"), qty(5), "order-2", "e2", new Date(0)),
    ).toThrow(BusinessRuleError);
  });

  it("rejects releasing an unknown reservation", () => {
    const inventory = item();
    inventory.receive(qty(3), "e1", new Date(0));
    expect(() => inventory.releaseReservation("missing", "e2", new Date(0))).toThrow(
      BusinessRuleError,
    );
  });
});
