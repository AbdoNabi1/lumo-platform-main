import { Money, UniqueEntityId } from "@platform/domain";
import { Order } from "../domain/order";
import { OrderItem } from "../domain/order-item";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";

export interface FixtureLine {
  /** The order item's id (the canonical `orderItemRef`). */
  readonly id: string;
  readonly productRef: string;
  readonly quantity: number;
  readonly variantRef?: string;
}

function unwrap<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid VO");
  return result.value;
}

/** A placed order with exactly these lines (low-entropy ids are the caller's business). */
export function placeOrderWithLines(
  orderId: string,
  orderNumber: string,
  lines: readonly FixtureLine[],
  eventId: string,
): Order {
  const items = lines.map((line) => {
    const price = unwrap(Money.create(1999, "USD"));
    const variant =
      line.variantRef === undefined
        ? undefined
        : { variantRef: line.variantRef, sku: `SKU-${line.variantRef}`, variantTitle: null };
    const snapshot = unwrap(ProductSnapshot.create(line.productRef, "Toy Wagon", price, variant));
    return OrderItem.create(UniqueEntityId.from(line.id), snapshot, line.quantity);
  });
  return Order.place(
    UniqueEntityId.from(orderId),
    unwrap(OrderNumber.create(orderNumber)),
    "customer-1",
    "USD",
    items,
    unwrap(AddressSnapshot.create("1 Main St", "Town", "12345", "US")),
    eventId,
    new Date("2026-12-13T00:00:00.000Z"),
  );
}
