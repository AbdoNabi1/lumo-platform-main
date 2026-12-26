import { Money, UniqueEntityId } from "@platform/domain";
import { Order } from "../domain/order";
import { OrderItem } from "../domain/order-item";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import {
  type OrderDiscountLine,
  OrderTotalsSnapshot,
} from "../domain/value-objects/order-totals-snapshot";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import { id } from "./order-refund-fixture";

function must<T>(result: { readonly ok: true; readonly value: T } | { readonly ok: false }): T {
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

/** `variantRef` null = an old line without a variant. */
export function snapshotOf(
  product: string,
  priceMinor: number,
  variantRef: string | null = `${product}-v`,
): ProductSnapshot {
  return must(
    ProductSnapshot.create(
      product,
      product,
      must(Money.create(priceMinor, "EGP")),
      variantRef === null
        ? undefined
        : { variantRef, sku: `SKU-${variantRef}`, variantTitle: null },
    ),
  );
}

export const TEE = snapshotOf("tee", 50_000);
export const MUG = snapshotOf("mug", 30_000);

/** `line` is a number for a fixed id, or the id itself where ids must be unique across a database. */
export const orderEditLine = (
  line: number | string,
  snapshot: ProductSnapshot,
  quantity: number,
  discountMinor?: number,
): OrderItem =>
  OrderItem.create(
    UniqueEntityId.from(typeof line === "number" ? id(line) : line),
    snapshot,
    quantity,
    undefined,
    discountMinor,
  );

interface TotalsOver {
  readonly discountMinor?: number;
  readonly shippingMinor?: number;
  readonly shippingDiscountMinor?: number;
  readonly discounts?: readonly OrderDiscountLine[];
  readonly shippingMethod?: string;
  readonly shippingName?: string;
}

/** A checkout order that waits for its cash. `"legacy"` = placed the old way, without totals. */
export function editableOrder(
  items: readonly OrderItem[],
  over: TotalsOver = {},
  kind: "checkout" | "legacy" = "checkout",
  orderId: string = id(90),
): Order {
  const address = must(AddressSnapshot.create("1 Main St", "Cairo", "12345", "EG"));
  const number = must(OrderNumber.create(`E-${orderId}`));
  const subtotalMinor = items.reduce((sum, item) => sum + item.lineTotal.amountMinor, 0);
  const discountMinor =
    over.discountMinor ?? items.reduce((sum, item) => sum + (item.discountMinor ?? 0), 0);
  const shippingMinor = over.shippingMinor ?? 0;
  if (kind === "legacy") {
    return Order.place(
      UniqueEntityId.from(orderId),
      number,
      "customer-1",
      "EGP",
      items,
      address,
      crypto.randomUUID(),
      new Date(0),
    );
  }
  return Order.createFromCheckout(
    UniqueEntityId.from(orderId),
    number,
    "customer-1",
    "EGP",
    items,
    address,
    address,
    OrderTotalsSnapshot.create({
      subtotalMinor,
      discountMinor,
      taxMinor: 0,
      totalMinor: subtotalMinor - discountMinor + shippingMinor - (over.shippingDiscountMinor ?? 0),
      currency: "EGP",
      ...over,
      shippingMinor,
    }),
    `checkout-${orderId}`,
    crypto.randomUUID(),
    new Date(0),
  );
}
