import { Money, UniqueEntityId } from "@platform/domain";
import { Order } from "../domain/order";
import { OrderEvent, type OrderEventType } from "../domain/order-event";
import { OrderItem } from "../domain/order-item";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import { id } from "./order-refund-fixture";

function must<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

/** A stored order whose last history entry is `status`. */
export function orderAt(status: OrderEventType): Order {
  const price = must(Money.create(1_000, "EGP"));
  const snapshot = must(ProductSnapshot.create("p1", "Product", price));
  return Order.reconstitute(
    UniqueEntityId.from(id(90)),
    must(OrderNumber.create("1001")),
    "customer-1",
    "EGP",
    [OrderItem.create(UniqueEntityId.from(id(71)), snapshot, 2)],
    must(AddressSnapshot.create("1 Main St", "Cairo", "12345", "EG")),
    [OrderEvent.create(UniqueEntityId.from(id(80)), status, new Date(0))],
    1,
  );
}
