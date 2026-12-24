import type { OrderRepository } from "@platform/orders";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OrdersTxLinesAdapter } from "./fulfillment-order-lines.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ORDER = "00000000-0000-4000-8000-000000000001";
const TX = { marker: "the caller's transaction" };

function adapterAnswering(order: unknown) {
  const findById = vi.fn().mockResolvedValue(order);
  return {
    findById,
    adapter: new OrdersTxLinesAdapter({ findById } as Pick<OrderRepository, "findById">),
  };
}

describe("OrdersTxLinesAdapter", () => {
  it("maps the order's lines, net of refunded units, to authoritative facts and reads with the caller's tenant AND transaction", async () => {
    const { adapter, findById } = adapterAnswering({
      items: [
        {
          id: { toString: () => "line-1" },
          snapshot: { productId: "p-1", variantRef: "v-1" },
          quantity: 5,
          netQuantity: 2,
        },
        {
          id: { toString: () => "line-2" },
          snapshot: { productId: "p-2" },
          quantity: 1,
          netQuantity: 1,
        },
        {
          id: { toString: () => "line-3" },
          snapshot: { productId: "p-3" },
          quantity: 4,
          netQuantity: 0,
        },
      ],
    });

    const lines = await adapter.linesOfInTx(ORDER, TENANT, TX);

    expect(lines).toEqual([
      { orderItemRef: "line-1", productRef: "p-1", variantRef: "v-1", quantity: 2 },
      { orderItemRef: "line-2", productRef: "p-2", variantRef: null, quantity: 1 },
    ]);
    expect(findById).toHaveBeenCalledTimes(1);
    expect(findById.mock.calls[0]?.[0]).toBe(ORDER);
    expect(findById.mock.calls[0]?.[1]).toBe(TENANT);
    expect(findById.mock.calls[0]?.[2]).toBe(TX);
  });

  it("answers null for a missing order (or another tenant's), never an empty list", async () => {
    const { adapter } = adapterAnswering(null);

    expect(await adapter.linesOfInTx(ORDER, TENANT, TX)).toBeNull();
  });

  it("propagates a failed read so a create never proceeds on unavailable facts", async () => {
    const findById = vi.fn().mockRejectedValue(new Error("db down"));
    const adapter = new OrdersTxLinesAdapter({ findById } as Pick<OrderRepository, "findById">);

    await expect(adapter.linesOfInTx(ORDER, TENANT, TX)).rejects.toThrow("db down");
  });
});
