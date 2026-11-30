import type { ExistingOrderLookupPort } from "@platform/checkout";
import type { OrderController } from "@platform/orders";

interface FoundOrderBody {
  readonly orderId: string;
  readonly customerRef: string;
}

/**
 * Real `ExistingOrderLookupPort` over Orders' own `FindOrderByCheckoutRef` (through its controller, the
 * public surface): the live order already placed for a checkout session, in the request's tenant.
 *
 * `CompleteCheckout` asks before it creates an order. Orders commit in their own transaction, so when the
 * session's save fails after the order exists, the retry finds that order here and reuses it instead of
 * placing a second one (PR #29 review-2 finding 1). A 404 is "no live order" (also a cancelled one); any
 * other status THROWS - an unreadable answer must never be taken as "none", or the guard would let a
 * duplicate through exactly when Orders is struggling.
 */
export class CheckoutExistingOrderAdapter implements ExistingOrderLookupPort {
  private readonly orders: Pick<OrderController, "findByCheckoutRef">;

  constructor(orders: Pick<OrderController, "findByCheckoutRef">) {
    this.orders = orders;
  }

  async findForCheckout(input: {
    readonly tenantId: string;
    readonly checkoutSessionId: string;
  }): Promise<{ readonly orderRef: string; readonly customerRef?: string } | null> {
    const response = await this.orders.findByCheckoutRef({
      tenantId: input.tenantId,
      checkoutRef: input.checkoutSessionId,
    });
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new Error(
        `CheckoutExistingOrderAdapter: could not look up the order of checkout session ` +
          `"${input.checkoutSessionId}" (status ${response.status})`,
      );
    }
    const found = response.body as FoundOrderBody;
    return { orderRef: found.orderId, customerRef: found.customerRef };
  }
}
