import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@platform/utils";
import { OrdersPaymentVoidAdapter } from "./orders-payment-void.adapter";

function setup(voidIntent: ReturnType<typeof vi.fn>) {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  const adapter = new OrdersPaymentVoidAdapter({ voidIntent }, log as unknown as Logger);
  return { warn: log.warn, run: () => adapter.voidPayment("intent-1", "tenant-a") };
}

describe("OrdersPaymentVoidAdapter (cancel an unpaid order's payment)", () => {
  it.each(["cancelled", "captured", "refunded"])(
    "hands the payment to Payments; %s is nothing to report",
    async (status) => {
      const voidIntent = vi.fn().mockResolvedValue({ status: 200, body: { status } });
      const { run, warn } = setup(voidIntent);

      await run();

      expect(voidIntent).toHaveBeenCalledExactlyOnceWith({
        tenantId: "tenant-a",
        paymentIntentId: "intent-1",
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "a card that is still held",
      vi.fn().mockResolvedValue({ status: 200, body: { status: "authorized" } }),
    ],
    [
      "a refusal",
      vi.fn().mockResolvedValue({ status: 409, body: { message: "No for guest@x.com" } }),
    ],
    ["a failure", vi.fn().mockRejectedValue(new Error("guest@x.com"))],
  ])("logs %s with ids only, and never throws", async (_what, voidIntent) => {
    const { run, warn } = setup(voidIntent);

    await expect(run()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain("intent-1");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("guest@x.com");
  });
});
