import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, Money, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import { Order } from "../domain/order";
import type { OrderRepository } from "../domain/order-repository";
import { OrderItem } from "../domain/order-item";
import { recordedLineDiscounts } from "../domain/refund-quote";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import {
  type OrderDiscountLine,
  OrderTotalsSnapshot,
} from "../domain/value-objects/order-totals-snapshot";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import type { OrderNumberAllocator } from "./ports";

export interface CreateOrderFromCheckoutAddressInput {
  /** Plan 3A: who receives the order, and the second address line. */
  readonly name?: string;
  readonly phone?: string;
  readonly line2?: string;
  readonly line1: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
  /** Plan 3C: the governorate / region / emirate (ISO 3166-2). */
  readonly province?: string;
}

function toExtra(address: CreateOrderFromCheckoutAddressInput) {
  return {
    recipientName: address.name,
    phone: address.phone,
    line2: address.line2,
    ...(address.province === undefined ? {} : { province: address.province }),
  };
}

export interface CreateOrderFromCheckoutItemInput {
  readonly productId: string;
  readonly name: string;
  readonly unitPriceAmountMinor: number;
  readonly quantity: number;
  /** Plan 2A: the variant sold (all three together, or none for a legacy line). */
  readonly variantRef?: string;
  readonly sku?: string;
  readonly variantTitle?: string | null;
  /** What discounts took off the whole line. Recorded only when every line's adds up to the order's. */
  readonly discountMinor?: number;
}

export interface CreateOrderFromCheckoutTotalsInput {
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly shippingMinor: number;
  readonly discountMinor: number;
  readonly totalMinor: number;
  /** Plan 3B: the shipping method the shopper selected, snapshotted into the order's totals. */
  readonly shippingMethod?: string;
  /** Plan 3C: the rate's name as the shopper saw it. */
  readonly shippingName?: string;
  /** Plan 3C: whether the tax is already inside the prices. */
  readonly taxIncluded?: boolean;
  /** Phase 2: the free-shipping part of the discounts; absent on older orders. */
  readonly shippingDiscountMinor?: number;
  /** Phase 2: each discount the shopper got; absent on older orders. */
  readonly discounts?: readonly OrderDiscountLine[];
}

export interface CreateOrderFromCheckoutInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly checkoutRef: string;
  readonly customerRef: string;
  readonly currency: string;
  readonly items: readonly CreateOrderFromCheckoutItemInput[];
  readonly billingAddress: CreateOrderFromCheckoutAddressInput;
  readonly shippingAddress: CreateOrderFromCheckoutAddressInput;
  readonly totals: CreateOrderFromCheckoutTotalsInput;
}

export interface CreateOrderFromCheckoutOutput {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: string;
}

export interface CreateOrderFromCheckoutDeps {
  readonly orders: OrderRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly orderNumbers: OrderNumberAllocator;
}

/** Creates an order from Checkout's order-draft snapshot — the only entry point to the full Sprint 4.7 lifecycle. */
export class CreateOrderFromCheckout implements UseCase<
  CreateOrderFromCheckoutInput,
  CreateOrderFromCheckoutOutput,
  DomainError
> {
  private readonly deps: CreateOrderFromCheckoutDeps;

  constructor(deps: CreateOrderFromCheckoutDeps) {
    this.deps = deps;
  }

  async execute(
    input: CreateOrderFromCheckoutInput,
  ): Promise<Result<CreateOrderFromCheckoutOutput, DomainError>> {
    const checkoutRef = Guard.againstEmpty(input.checkoutRef, "checkoutRef");
    if (!checkoutRef.ok) return err(checkoutRef.error);
    const customerRef = Guard.againstEmpty(input.customerRef, "customerRef");
    if (!customerRef.ok) return err(customerRef.error);
    if (input.items.length === 0) {
      return err(
        new ValidationError("An order needs at least one item", [
          { field: "items", message: "at least one is required" },
        ]),
      );
    }

    // All lines or none. A record that does not add up never refuses or changes the order.
    const discounts = recordedLineDiscounts(
      input.items.map((item) => ({
        unitPriceMinor: item.unitPriceAmountMinor,
        quantity: item.quantity,
        discountMinor: item.discountMinor,
      })),
      input.totals.discountMinor,
    );
    const items: OrderItem[] = [];
    for (const [index, item] of input.items.entries()) {
      if (!Number.isInteger(item.quantity) || item.quantity < 1) {
        return err(
          new ValidationError("Invalid quantity", [
            { field: "quantity", message: "must be a positive integer" },
          ]),
        );
      }
      const unitPrice = Money.create(item.unitPriceAmountMinor, input.currency);
      if (!unitPrice.ok) return err(unitPrice.error);
      const snapshot = ProductSnapshot.create(
        item.productId,
        item.name,
        unitPrice.value,
        item.variantRef === undefined
          ? undefined
          : {
              variantRef: item.variantRef,
              sku: item.sku ?? "",
              variantTitle: item.variantTitle ?? null,
            },
      );
      if (!snapshot.ok) return err(snapshot.error);
      items.push(
        OrderItem.create(
          UniqueEntityId.from(this.deps.idGenerator.generate()),
          snapshot.value,
          item.quantity,
          undefined,
          discounts?.[index],
        ),
      );
    }

    const billingAddress = AddressSnapshot.create(
      input.billingAddress.line1,
      input.billingAddress.city,
      input.billingAddress.postalCode,
      input.billingAddress.country,
      toExtra(input.billingAddress),
    );
    if (!billingAddress.ok) return err(billingAddress.error);
    const shippingAddress = AddressSnapshot.create(
      input.shippingAddress.line1,
      input.shippingAddress.city,
      input.shippingAddress.postalCode,
      input.shippingAddress.country,
      toExtra(input.shippingAddress),
    );
    if (!shippingAddress.ok) return err(shippingAddress.error);

    const totals = OrderTotalsSnapshot.create({ ...input.totals, currency: input.currency });

    return this.deps.unitOfWork.run<Result<CreateOrderFromCheckoutOutput, DomainError>>(
      async (tx) => {
        // Allocated inside the order's transaction: a failed save rolls the counter back too.
        const orderNumber = OrderNumber.create(
          await this.deps.orderNumbers.next(input.tenantId, tx),
        );
        if (!orderNumber.ok) return err(orderNumber.error);
        const id = UniqueEntityId.from(this.deps.idGenerator.generate());
        const order = Order.createFromCheckout(
          id,
          orderNumber.value,
          input.customerRef,
          input.currency,
          items,
          shippingAddress.value,
          billingAddress.value,
          totals,
          input.checkoutRef,
          this.deps.idGenerator.generate(),
          this.deps.clock.now(),
        );
        await this.deps.orders.save(order, input.tenantId, tx);
        return ok({
          orderId: id.toString(),
          orderNumber: orderNumber.value.value,
          status: order.status,
        });
      },
    );
  }
}
