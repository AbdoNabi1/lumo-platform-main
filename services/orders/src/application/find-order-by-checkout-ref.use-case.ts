import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { CheckoutOrderLookup } from "../domain/order-repository";

export interface FindOrderByCheckoutRefInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  /** The checkout session the order was placed for. */
  readonly checkoutRef: string;
}

export interface FindOrderByCheckoutRefOutput {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly customerRef: string;
  readonly status: string;
}

export interface FindOrderByCheckoutRefDeps {
  readonly orders: CheckoutOrderLookup;
}

/**
 * Reads the LIVE (not cancelled) order placed for a checkout session, in the caller's tenant. Checkout
 * asks before it creates an order, so a retry after a failed session save reuses the order that already
 * exists instead of placing a second one (PR #29 review-2 finding 1). A read only: nothing is written.
 */
export class FindOrderByCheckoutRef implements UseCase<
  FindOrderByCheckoutRefInput,
  FindOrderByCheckoutRefOutput,
  DomainError
> {
  private readonly deps: FindOrderByCheckoutRefDeps;

  constructor(deps: FindOrderByCheckoutRefDeps) {
    this.deps = deps;
  }

  async execute(
    input: FindOrderByCheckoutRefInput,
  ): Promise<Result<FindOrderByCheckoutRefOutput, DomainError>> {
    const order = await this.deps.orders.findLiveByCheckoutRef(input.checkoutRef, input.tenantId);
    if (order === null) {
      return err(new NotFoundError("No order for this checkout"));
    }
    return ok({
      orderId: order.id.toString(),
      orderNumber: order.orderNumber.value,
      customerRef: order.customerRef,
      status: order.status,
    });
  }
}
