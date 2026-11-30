import { describe, expect, it } from "vitest";
import type { OrderController } from "@platform/orders";
import { CheckoutExistingOrderAdapter } from "./checkout-existing-order.adapter";

type FindByCheckoutRef = OrderController["findByCheckoutRef"];

function adapterAnswering(status: number, body: unknown) {
  const calls: Parameters<FindByCheckoutRef>[0][] = [];
  const adapter = new CheckoutExistingOrderAdapter({
    findByCheckoutRef: async (input) => {
      calls.push(input);
      return { status, body };
    },
  });
  return { adapter, calls };
}

const query = { tenantId: "tenant-a", checkoutSessionId: "00000000-0000-4000-8000-000000000001" };

describe("CheckoutExistingOrderAdapter", () => {
  it("asks Orders for the session's order in the request's tenant and returns its ref and customer", async () => {
    const { adapter, calls } = adapterAnswering(200, {
      orderId: "00000000-0000-4000-8000-000000000009",
      orderNumber: "1001",
      customerRef: "customer-1",
      status: "created",
    });

    const found = await adapter.findForCheckout(query);

    expect(found).toEqual({
      orderRef: "00000000-0000-4000-8000-000000000009",
      customerRef: "customer-1",
    });
    expect(calls).toEqual([{ tenantId: "tenant-a", checkoutRef: query.checkoutSessionId }]);
  });

  it("maps 'no live order' (404) to null", async () => {
    const { adapter } = adapterAnswering(404, { error: { code: "NOT_FOUND" } });

    expect(await adapter.findForCheckout(query)).toBeNull();
  });

  it("throws on any other answer: an unreadable answer is never 'no order'", async () => {
    for (const status of [409, 422, 500]) {
      const { adapter } = adapterAnswering(status, { error: { code: "X" } });
      await expect(adapter.findForCheckout(query)).rejects.toThrow(`status ${status}`);
    }
  });
});
