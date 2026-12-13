import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderController } from "@platform/orders";
import { OrdersLinesAdapter } from "./fulfillment-order-lines.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ORDER = "00000000-0000-4000-8000-000000000001";

function adapterAnswering(response: { status: number; body?: unknown }) {
  const getOrder = vi.fn().mockResolvedValue(response);
  return {
    getOrder,
    adapter: new OrdersLinesAdapter({ getOrder } as Pick<OrderController, "getOrder">),
  };
}

describe("OrdersLinesAdapter", () => {
  it("maps the order's lines to authoritative facts, reading in the caller's tenant", async () => {
    const { adapter, getOrder } = adapterAnswering({
      status: 200,
      body: {
        items: [
          {
            id: { toString: () => "line-1" },
            snapshot: { productId: "p-1", variantRef: "v-1" },
            quantity: 2,
          },
          { id: { toString: () => "line-2" }, snapshot: { productId: "p-2" }, quantity: 1 },
        ],
      },
    });

    const lines = await adapter.linesOf(ORDER, TENANT);

    expect(lines).toEqual([
      { orderItemRef: "line-1", productRef: "p-1", variantRef: "v-1", quantity: 2 },
      { orderItemRef: "line-2", productRef: "p-2", variantRef: null, quantity: 1 },
    ]);
    expect(getOrder).toHaveBeenCalledWith({ tenantId: TENANT, orderId: ORDER });
  });

  it("answers null for a missing order (or another tenant's), never an empty list", async () => {
    const { adapter } = adapterAnswering({ status: 404 });

    expect(await adapter.linesOf(ORDER, TENANT)).toBeNull();
  });

  it("throws when the order cannot be read, so a create never proceeds unvalidated", async () => {
    const { adapter } = adapterAnswering({ status: 500, body: { message: "boom" } });

    await expect(adapter.linesOf(ORDER, TENANT)).rejects.toThrow("order lines unavailable");
  });

  it("propagates a rejected read", async () => {
    const getOrder = vi.fn().mockRejectedValue(new Error("db down"));
    const adapter = new OrdersLinesAdapter({ getOrder } as Pick<OrderController, "getOrder">);

    await expect(adapter.linesOf(ORDER, TENANT)).rejects.toThrow("db down");
  });
});
