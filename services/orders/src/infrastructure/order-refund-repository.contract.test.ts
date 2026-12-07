import { beforeEach, describe, expect, it } from "vitest";
import type { OrderRefundRepository } from "../domain/order-refund-repository";
import { id, refund, refundPrismaFixture } from "../testing/order-refund-fixture";
import { InMemoryOrderRefundRepository } from "./in-memory-order-refund-repository";
import { PrismaOrderRefundRepository } from "./prisma-order-refund-repository";

const layers: [string, () => { repo: OrderRefundRepository; tx: unknown }][] = [
  ["memory", () => ({ repo: new InMemoryOrderRefundRepository(), tx: {} })],
  [
    "prisma fake",
    () => {
      const fake = refundPrismaFixture();
      return { repo: new PrismaOrderRefundRepository({ prisma: fake.database }), tx: fake.client };
    },
  ],
];
describe.each(layers)("refund repository contract: %s", (_name, make) => {
  beforeEach(() => {
    expect.hasAssertions();
  });
  it("deduplicates by payment refund identity, not amount", async () => {
    const { repo, tx } = make();
    const a = refund(1);
    expect(await repo.insertIfAbsent(a, a.tenantId, tx)).toBe(true);
    expect(
      await repo.insertIfAbsent(refund(2, { paymentRefundId: a.paymentRefundId }), a.tenantId, tx),
    ).toBe(false);
    expect(await repo.insertIfAbsent(refund(3), a.tenantId, tx)).toBe(true);
    expect(await repo.listByOrder(a.tenantId, a.orderId, tx)).toHaveLength(2);
  });
  it("separates tenants and sums only present requested orders", async () => {
    const { repo, tx } = make();
    const a = refund(1);
    const b = refund(2, { tenantId: "tenant-b", paymentRefundId: a.paymentRefundId });
    expect(await repo.insertIfAbsent(a, "tenant-a", tx)).toBe(true);
    expect(await repo.insertIfAbsent(b, "tenant-b", tx)).toBe(true);
    expect(await repo.listByOrder("other", a.orderId, tx)).toEqual([]);
    expect(await repo.sumCompletedByOrders("tenant-a", [a.orderId, id(89)], tx)).toEqual(
      new Map([[a.orderId, 100]]),
    );
    expect(await repo.sumCompletedByOrders("other", [a.orderId], tx)).toEqual(new Map());
  });
  it("allows multiple null keys and sorts by time then id", async () => {
    const { repo, tx } = make();
    expect(await repo.insertIfAbsent(refund(2, { paymentRefundId: null }), "tenant-a", tx)).toBe(
      true,
    );
    expect(await repo.insertIfAbsent(refund(1, { paymentRefundId: null }), "tenant-a", tx)).toBe(
      true,
    );
    expect((await repo.listByOrder("tenant-a", id(90), tx)).map((r) => r.id)).toEqual([
      id(1),
      id(2),
    ]);
  });
  it("rejects a duplicate primary key for a different refund", async () => {
    const { repo, tx } = make();
    await repo.insertIfAbsent(refund(1), "tenant-a", tx);
    await expect(
      repo.insertIfAbsent(refund(1, { paymentRefundId: id(200) }), "tenant-a", tx),
    ).rejects.toThrow();
  });
  it("rejects mismatched tenant", async () => {
    const { repo, tx } = make();
    await expect(repo.insertIfAbsent(refund(1), "other", tx)).rejects.toThrow();
  });
});
