import { describe, expect, it, vi } from "vitest";
import type { Principal } from "@platform/contracts";
import type { PaymentController } from "@platform/payments";
import type { WiredAdmin } from "../composition";
import type { AdminGuard } from "../interfaces/admin-guard";
import { PaymentsAdminController } from "../interfaces/payments.admin-controller";
import { paymentsRoutes } from "./payments-routes";

/**
 * Wave 3b-2a (N9): the payments refund route has no `attemptId`, so "not confirmed" must never reach
 * the caller as a 2xx.
 */
const staff: Principal = { id: "staff-1", kind: "staff", roles: [], tenantId: "t-1" };
const UNCONFIRMED = {
  paymentIntentId: "intent-1",
  status: "captured",
  refundId: "refund-1",
  state: "unconfirmed",
  amountMinor: 400,
  currency: "EGP",
};

async function post(answer: { status: number; body: unknown }) {
  const refundLifecycle = vi.fn().mockResolvedValue(answer);
  const guard = { ensure: () => Promise.resolve(null) } as unknown as AdminGuard;
  const payments = new PaymentsAdminController({
    payments: { refundLifecycle } as unknown as PaymentController,
    guard,
  });
  const route = paymentsRoutes({ payments } as unknown as WiredAdmin).find(
    (candidate) =>
      candidate.method === "POST" && candidate.path === "/payment-intents/:paymentIntentId/refund",
  )!;
  const response = await route.handle({
    params: { paymentIntentId: "intent-1" },
    body: { amountMinor: 400, currency: "EGP" },
    query: {},
    context: { principal: staff, tenantId: "t-1", headers: { "idempotency-key": "key-1" } },
  } as never);
  expect(refundLifecycle).toHaveBeenCalledTimes(1);
  return response;
}

describe("POST /payment-intents/:id/refund - an unconfirmed refund", () => {
  it("turns a 202 into 409 REFUND_UNCONFIRMED, naming the open refund", async () => {
    const response = await post({ status: 202, body: UNCONFIRMED });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "REFUND_UNCONFIRMED",
      retryable: false,
      refundId: "refund-1",
      amountMinor: 400,
      currency: "EGP",
    });
  });

  it.each([
    { status: 200, body: { status: "refunded" } },
    { status: 409, body: { code: "REFUND_REFUSED" } },
    { status: 404, body: { code: "NOT_FOUND" } },
  ])("passes a $status answer through unchanged", async (answer) => {
    expect(await post(answer)).toEqual(answer);
  });
});
