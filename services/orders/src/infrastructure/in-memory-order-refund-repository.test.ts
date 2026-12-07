import { expect, it } from "vitest";
import { InMemoryOrderRefundRepository } from "./in-memory-order-refund-repository";

it("deduplicates the same payment refund for a tenant", async () => {
  expect.hasAssertions();
  const repo = new InMemoryOrderRefundRepository();
  const record = {
    id: "00000000-0000-4000-8000-000000000001",
    tenantId: "a",
    orderId: "00000000-0000-4000-8000-000000000002",
    paymentIntentId: "00000000-0000-4000-8000-000000000003",
    paymentRefundId: "00000000-0000-4000-8000-000000000004",
    source: "returns" as const,
    amountMinor: 100,
    currency: "EGP",
    refundedAt: new Date(0),
  };
  expect(await repo.insertIfAbsent(record, "a")).toBe(true);
  expect(await repo.insertIfAbsent(record, "a")).toBe(false);
  expect(await repo.listByOrder("a", record.orderId)).toHaveLength(1);
});
