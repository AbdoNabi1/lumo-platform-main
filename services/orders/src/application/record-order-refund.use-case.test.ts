import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderRepository } from "../domain/order-repository";
import { InMemoryOrderRefundRepository } from "../infrastructure/in-memory-order-refund-repository";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { RecordOrderRefund } from "./record-order-refund.use-case";

beforeEach(() => {
  expect.hasAssertions();
});
const orderId = "00000000-0000-4000-8000-000000000001";
const refundId = "00000000-0000-4000-8000-000000000002";
const intentId = "00000000-0000-4000-8000-000000000003";
const recordId = "00000000-0000-4000-8000-000000000004";
const input = {
  tenantId: "a",
  orderId,
  paymentIntentId: intentId,
  paymentRefundId: refundId,
  amountMinor: 2500,
  currency: "USD",
  refundedAt: new Date("2026-01-01"),
  source: "returns" as const,
};

function fixture() {
  const findById = vi.fn((id: string, tenant: string) =>
    Promise.resolve(
      id === orderId && tenant === "a"
        ? { id: { toString: () => orderId }, currency: "USD" }
        : null,
    ),
  );
  const orders = { findById } as unknown as OrderRepository;
  const refunds = new InMemoryOrderRefundRepository();
  const useCase = new RecordOrderRefund({
    orders,
    refunds,
    unitOfWork: new InMemoryUnitOfWork(),
    idGenerator: { generate: () => recordId },
  });
  return { findById, refunds, useCase };
}

describe("RecordOrderRefund", () => {
  it("records once and deduplicates by payment refund id", async () => {
    const { useCase, refunds } = fixture();
    expect(await useCase.execute(input)).toEqual({
      ok: true,
      value: { recorded: true, orderId, recordId },
    });
    expect(await useCase.execute(input)).toEqual({
      ok: true,
      value: { recorded: false, reason: "duplicate" },
    });
    expect(await refunds.listByOrder("a", orderId)).toHaveLength(1);
  });
  it("records distinct refund ids of equal amount", async () => {
    const { useCase, refunds } = fixture();
    expect((await useCase.execute(input)).ok).toBe(true);
    // Different record ids are required by the repository's primary key.
    const second = new RecordOrderRefund({
      orders: {
        findById: () => Promise.resolve({ id: { toString: () => orderId }, currency: "USD" }),
      } as unknown as OrderRepository,
      refunds,
      unitOfWork: new InMemoryUnitOfWork(),
      idGenerator: { generate: () => "00000000-0000-4000-8000-000000000005" },
    });
    expect(
      await second.execute({ ...input, paymentRefundId: "00000000-0000-4000-8000-000000000006" }),
    ).toMatchObject({ ok: true, value: { recorded: true } });
    expect(await refunds.listByOrder("a", orderId)).toHaveLength(2);
  });
  it("uses the same transaction for both operations and propagates DB errors", async () => {
    const { useCase, findById, refunds } = fixture();
    const insert = vi.spyOn(refunds, "insertIfAbsent");
    const tx = {};
    await useCase.executeIn(input, tx);
    expect(findById).toHaveBeenCalledWith(orderId, "a", tx);
    expect(insert).toHaveBeenCalledWith(expect.anything(), "a", tx);
    const error = new Error("db down");
    insert.mockRejectedValueOnce(error);
    await expect(useCase.executeIn(input, tx)).rejects.toBe(error);
  });
  it("acknowledges malformed order ids before any lookup", async () => {
    const { useCase, findById } = fixture();
    expect(await useCase.execute({ ...input, orderId: "not-an-id" })).toEqual({
      ok: true,
      value: { recorded: false, reason: "order_not_found" },
    });
    expect(findById).not.toHaveBeenCalled();
  });
  it("acknowledges another tenant and currency mismatch", async () => {
    const { useCase, refunds } = fixture();
    expect(await useCase.execute({ ...input, tenantId: "b" })).toEqual({
      ok: true,
      value: { recorded: false, reason: "order_not_found" },
    });
    expect(await useCase.execute({ ...input, currency: "EGP" })).toEqual({
      ok: true,
      value: { recorded: false, reason: "currency_mismatch" },
    });
    expect(await refunds.listByOrder("a", orderId)).toHaveLength(0);
  });
  it.each([
    { amountMinor: 0 },
    { amountMinor: -1 },
    { amountMinor: 1.5 },
    { tenantId: "" },
    { orderId: "" },
    { paymentIntentId: "" },
    { paymentRefundId: "" },
    { currency: "EG" },
    { currency: "1GP" },
    { source: "invalid" as "returns" },
    { refundedAt: new Date("invalid") },
  ])(
    "rejects invalid input %o with the validation contract before reads or writes",
    async (invalid) => {
      const { useCase, findById, refunds } = fixture();
      const insert = vi.spyOn(refunds, "insertIfAbsent");
      const result = await useCase.execute({ ...input, ...invalid });
      expect(result.ok).toBe(false);
      if (!result.ok)
        expect(result.error).toMatchObject({
          code: "VALIDATION",
          message: "Invalid order refund",
          fields: [{ field: "refund", message: "Invalid refund data" }],
        });
      expect(findById).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    },
  );
  it("treats lowercase valid currency as a mismatch", async () => {
    const { useCase } = fixture();
    expect(await useCase.execute({ ...input, currency: "usd" })).toEqual({
      ok: true,
      value: { recorded: false, reason: "currency_mismatch" },
    });
  });
});
