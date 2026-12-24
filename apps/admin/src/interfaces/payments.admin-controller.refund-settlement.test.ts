import { describe, expect, it, vi } from "vitest";
import type { Principal } from "@platform/contracts";
import type { PaymentController } from "@platform/payments";
import type { AdminGuard } from "./admin-guard";
import { PaymentsAdminController } from "./payments.admin-controller";

/** Wave 3b-2a (T2b): settling and re-checking a refund need the refund permission. */

const principal: Principal = { id: "staff-1", kind: "staff", roles: [], tenantId: "t-1" };

function controller(allowed: boolean) {
  const asked: string[] = [];
  const guard = {
    ensure: (_principal: Principal, permission: string) => {
      asked.push(permission);
      return Promise.resolve(allowed ? undefined : { status: 403, body: {} });
    },
  } as unknown as AdminGuard;
  const payments = {
    settleRefund: vi.fn().mockResolvedValue({ status: 200, body: "settled" }),
    checkRefund: vi.fn().mockResolvedValue({ status: 200, body: "checked" }),
  };
  const admin = new PaymentsAdminController({
    payments: payments as unknown as PaymentController,
    guard,
  });
  return { admin, payments, asked };
}

const settleInput = {
  tenantId: "t-1",
  paymentIntentId: "pi-1",
  refundId: "r-1",
  outcome: "paid" as const,
  note: "seen",
};
const checkInput = { tenantId: "t-1", paymentIntentId: "pi-1", refundId: "r-1" };

describe("PaymentsAdminController refund settlement", () => {
  it("refuses without payments:refund and calls nothing", async () => {
    const { admin, payments, asked } = controller(false);

    expect((await admin.settleRefund(principal, settleInput)).status).toBe(403);
    expect((await admin.checkRefund(principal, checkInput)).status).toBe(403);

    expect(asked).toEqual(["payments:refund", "payments:refund"]);
    expect(payments.settleRefund).not.toHaveBeenCalled();
    expect(payments.checkRefund).not.toHaveBeenCalled();
  });

  it("passes both through when allowed, settling as the signed-in person", async () => {
    const { admin, payments } = controller(true);

    expect((await admin.settleRefund(principal, settleInput)).body).toBe("settled");
    expect((await admin.checkRefund(principal, checkInput)).body).toBe("checked");

    expect(payments.settleRefund).toHaveBeenCalledWith({ ...settleInput, actorId: "staff-1" });
    expect(payments.checkRefund).toHaveBeenCalledWith(checkInput);
  });
});
