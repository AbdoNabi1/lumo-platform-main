import { BusinessRuleError, ProductRef, UniqueEntityId } from "@platform/domain";
import { describe, expect, it } from "vitest";
import { InventoryItem } from "./inventory-item";
import { Quantity } from "./value-objects/quantity";
import { WarehouseId } from "./value-objects/warehouse-id";

function held(): InventoryItem {
  const product = ProductRef.create("product-1");
  const warehouse = WarehouseId.create("warehouse-1");
  const stock = Quantity.create(5);
  const two = Quantity.create(2);
  if (!product.ok || !warehouse.ok || !stock.ok || !two.ok) throw new Error("fixture");
  const item = InventoryItem.create(UniqueEntityId.from("item-1"), product.value, warehouse.value);
  item.receive(stock.value, "e-1", new Date(0));
  item.reserve(UniqueEntityId.from("r-1"), two.value, "order-1", "e-2", new Date(0));
  item.pullDomainEvents();
  return item;
}

const state = (item: InventoryItem) => [
  item.stockLevel.onHand,
  item.stockLevel.reserved,
  item.reservations.map((r) => [r.id.toString(), r.quantity.value, r.reference]),
];

describe("InventoryItem.increaseReservation", () => {
  it("holds more under the same reservation and says that stock was reserved", () => {
    const item = held();
    item.increaseReservation("r-1", 3, "e-3", new Date(0));
    expect(state(item)).toEqual([5, 5, [["r-1", 5, "order-1"]]]);
    const [event, ...rest] = item.pullDomainEvents();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ data: { reason: "reserved", reserved: 5, available: 0 } });
  });

  it.each([
    ["more than is available", "r-1", 4],
    ["nothing", "r-1", 0],
    ["a fraction", "r-1", 1.5],
    ["a reservation that is not there", "r-9", 1],
  ])("refuses %s and changes nothing", (_name, reservationId, quantity) => {
    const item = held();
    expect(() => item.increaseReservation(reservationId, quantity, "e-3", new Date(0))).toThrow(
      BusinessRuleError,
    );
    expect(state(item)).toEqual([5, 2, [["r-1", 2, "order-1"]]]);
    expect(item.pullDomainEvents()).toEqual([]);
  });
});
