import { Entity, type Money, type UniqueEntityId } from "@platform/domain";
import type { ProductSnapshot } from "./value-objects/product-snapshot";

/** Units of one line that refunds took, by where they were. A refund still open counts: it may have been paid. */
export interface RefundedUnits {
  readonly unfulfilled: number;
  readonly fulfilled: number;
}

interface OrderItemProps {
  readonly snapshot: ProductSnapshot;
  readonly quantity: number;
  readonly refunded: RefundedUnits;
  /** What discounts took off the whole line; absent when the order did not record it. */
  readonly discountMinor?: number | undefined;
}

const NOTHING_REFUNDED: RefundedUnits = { unfulfilled: 0, fulfilled: 0 };

/** A purchased line: a product snapshot and the quantity ordered (identity by id). */
export class OrderItem extends Entity<OrderItemProps> {
  static create(
    id: UniqueEntityId,
    snapshot: ProductSnapshot,
    quantity: number,
    refunded: RefundedUnits = NOTHING_REFUNDED,
    discountMinor?: number,
  ): OrderItem {
    return new OrderItem({ snapshot, quantity, refunded, discountMinor }, id);
  }

  /** The same line with these refunded units; everything else stays. */
  withRefunded(refunded: RefundedUnits = NOTHING_REFUNDED): OrderItem {
    return new OrderItem({ ...this.props, refunded }, this.id);
  }

  get discountMinor(): number | undefined {
    return this.props.discountMinor;
  }

  get snapshot(): ProductSnapshot {
    return this.props.snapshot;
  }

  /** What was ORDERED. Never changes; to fulfil or reserve, read {@link netQuantity}. */
  get quantity(): number {
    return this.props.quantity;
  }

  get refunded(): RefundedUnits {
    return this.props.refunded;
  }

  /** What the order still asks for: ordered less the units refunded before they shipped. */
  get netQuantity(): number {
    return Math.max(0, this.props.quantity - this.props.refunded.unfulfilled);
  }

  /** What a return may still claim: also less the shipped units a refund already paid back. */
  get returnableQuantity(): number {
    return Math.max(0, this.netQuantity - this.props.refunded.fulfilled);
  }

  get lineTotal(): Money {
    return this.props.snapshot.unitPrice.times(this.props.quantity);
  }
}
