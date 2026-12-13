import type { FulfillmentWiringDeps } from "../composition";
import type { OrderLineFact, OrderLinesPort } from "../application/ports";

/**
 * Fixture for lifecycle tests that open fulfilments for fabricated order refs and do not care about
 * quantities: EVERY (tenant, order) answers one generous line per product, so creation (which now
 * resolves every item against the tenant order) succeeds. Quantity-sensitive tests seed
 * `InMemoryOrderLines` explicitly instead.
 */
export class GenerousOrderLines implements OrderLinesPort {
  private readonly productRefs: readonly string[];
  private readonly quantity: number;

  constructor(productRefs: readonly string[] = ["product-1"], quantity = 1000) {
    this.productRefs = productRefs;
    this.quantity = quantity;
  }

  linesOfInTx(): Promise<readonly OrderLineFact[] | null> {
    return Promise.resolve(
      this.productRefs.map((productRef, index) => ({
        orderItemRef: `line-${index + 1}`,
        productRef,
        variantRef: null,
        quantity: this.quantity,
      })),
    );
  }
}

/** Wiring for lifecycle fixtures: generous lines and the partial flag ON (several fulfilments per order). */
export function lifecycleWiring(
  productRefs: readonly string[] = ["product-1"],
): Pick<FulfillmentWiringDeps, "orderLines" | "partialFulfillmentEnabled"> {
  return {
    orderLines: new GenerousOrderLines(productRefs),
    partialFulfillmentEnabled: true,
  };
}
