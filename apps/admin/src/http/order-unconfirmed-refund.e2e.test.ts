import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@platform/utils";
import {
  MINUTE,
  refundHttpHarness,
  SECOND,
  T0,
  type RefundHttpHarness,
} from "./testing/refund-http-harness";

/** Wave 3b-2a (T3): what the order page and the payment read say about refunds that are not completed. */

let h: RefundHttpHarness;
let orderId: string;
let paymentIntentId: string;

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  h = await refundHttpHarness();
  ({ orderId, paymentIntentId } = await h.paidOrder());
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

const order = async (role: "admin" | "operator" = "admin") => {
  const answer = await h.send("GET", `/orders/${orderId}`, { role });
  expect(answer.status).toBe(200);
  return answer.body;
};

describe("unconfirmedRefund on the order (M14)", () => {
  it("U1 says which refund, how much, since when and through whom, also to an operator", async () => {
    const refundId = await h.seedRefund(paymentIntentId, { key: "k-1", sentAgoMs: MINUTE });

    const body = await order("operator");

    expect(body["unconfirmedRefund"]).toEqual({
      refundId,
      amountMinor: 1000,
      currency: "EGP",
      sentAt: new Date(T0.getTime() - MINUTE).toISOString(),
      provider: "stripe",
      canSettle: false,
    });
    expect(body).toMatchObject({ canRefund: false, refundable: false });
  });

  it("U2 can be settled from 10 minutes after it was sent", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", sentAgoMs: 10 * MINUTE - SECOND });
    expect(await order()).toMatchObject({ unconfirmedRefund: { canSettle: false } });
    h.advance(SECOND);
    expect(await order()).toMatchObject({ unconfirmedRefund: { canSettle: true } });
  });

  it.each([
    ["none", undefined],
    ["never sent", { key: "k-1" }],
    ["completed", { key: "k-1", sentAgoMs: MINUTE, settled: "completed" as const }],
    ["failed", { key: "k-1", sentAgoMs: MINUTE, settled: "failed" as const }],
  ])("U3 / U4 is absent, not null, when the refund is: %s", async (_name, refund) => {
    if (refund !== undefined) await h.seedRefund(paymentIntentId, refund);
    expect("unconfirmedRefund" in (await order())).toBe(false);
  });

  it.each([
    ["a return", "11111111-0000-4000-8000-000000000001:refund"],
    ["the payments route", "staff-key-1"],
  ])("U5 is shown whoever made it: %s", async (_name, key) => {
    const refundId = await h.seedRefund(paymentIntentId, { key, sentAgoMs: MINUTE });
    expect(await order()).toMatchObject({ unconfirmedRefund: { refundId } });
  });

  it("a refund that was never sent does not hide a later one that was", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", amountMinor: 400 });
    const sent = await h.seedRefund(paymentIntentId, {
      key: "k-2",
      amountMinor: 300,
      sentAgoMs: 0,
    });
    expect(await order()).toMatchObject({ unconfirmedRefund: { refundId: sent } });
  });

  it("U6 an unreadable payment leaves the page up, without the field and without Refund", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", sentAgoMs: MINUTE });
    vi.spyOn(h.admin.orders, "paymentIntentOf").mockRejectedValue(new Error("payments down"));
    const body = await order();
    expect("unconfirmedRefund" in body).toBe(false);
    expect(body["canRefund"]).toBe(false);
  });

  it("U7 part of the payment: Refund stays off although money is left", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", amountMinor: 400, sentAgoMs: MINUTE });
    expect(await order()).toMatchObject({
      unconfirmedRefund: { amountMinor: 400 },
      refundableBalanceMinor: 600,
      canRefund: false,
      refundable: false,
    });
  });

  it("a refund nobody sent holds its amount for 60 s, then the order offers it again", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", reservedAgoMs: 59 * SECOND });
    expect(await order()).toMatchObject({ refundableBalanceMinor: 0, canRefund: false });
    h.advance(SECOND);
    expect(await order()).toMatchObject({ refundableBalanceMinor: 1000, canRefund: true });
  });
});

describe("what a payment says was refunded (N14)", () => {
  const payment = async () => (await h.send("GET", `/payment-intents/${paymentIntentId}`)).body;

  it("Y6 counts and dates completed refunds only", async () => {
    await h.seedRefund(paymentIntentId, {
      key: "k-1",
      amountMinor: 300,
      reservedAgoMs: 3 * MINUTE,
      sentAgoMs: 3 * MINUTE,
      settled: "completed",
    });
    await h.seedRefund(paymentIntentId, {
      key: "k-2",
      amountMinor: 200,
      reservedAgoMs: 2 * MINUTE,
      sentAgoMs: 2 * MINUTE,
      settled: "failed",
    });
    await h.seedRefund(paymentIntentId, { key: "k-3", amountMinor: 400, sentAgoMs: MINUTE });

    expect(await payment()).toMatchObject({
      refundedAmountMinor: 300,
      refundedAt: new Date(T0.getTime() - 3 * MINUTE).toISOString(),
    });
  });

  it("with nothing completed it is 0 and has no date", async () => {
    await h.seedRefund(paymentIntentId, { key: "k-1", sentAgoMs: MINUTE });
    expect(await payment()).toMatchObject({ refundedAmountMinor: 0, refundedAt: null });
  });
});
