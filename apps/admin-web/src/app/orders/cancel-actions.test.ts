import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

const { cancelOrder, revalidatePath, readSession } = vi.hoisted(() => ({
  cancelOrder: vi.fn(),
  revalidatePath: vi.fn(),
  readSession: vi.fn(),
}));
vi.mock("@/lib/api/order-cancel", () => ({ cancelOrder }));
vi.mock("@/lib/auth/session", () => ({ readSession }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { cancelOrderAction } = await import("./cancel-actions");

const k = en.orderCancel;
const FORM = {
  orderId: "order-1",
  attemptId: "0d000000-0000-4000-8000-00000000000d",
  reason: "inventory",
  note: "  broken  ",
  notifyCustomer: "false",
  refund: "now",
  expectedRefundMinor: "2500",
  pageTenantId: "tenant-1",
  pagePrincipalId: "staff-1",
};
const act = (fields: Partial<Record<keyof typeof FORM, string>> = {}) => {
  const data = new FormData();
  for (const [name, value] of Object.entries({ ...FORM, ...fields })) data.set(name, value);
  return cancelOrderAction({ status: "idle" }, data);
};
const refund = { state: "refunded", amountMinor: 2500, currency: "EGP" };
const conflict = (code?: string) => ({ outcome: "conflict", message: "server text", code });

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-1" });
  cancelOrder.mockResolvedValue({ outcome: "ok", data: { refund } });
});

describe("cancelOrderAction", () => {
  it("sends exactly what was confirmed, and answers what became of the money", async () => {
    expect(await act()).toEqual({ status: "cancelled", refund });
    expect(cancelOrder.mock.calls).toEqual([
      [
        "order-1",
        {
          attemptId: FORM.attemptId,
          reason: "inventory",
          note: "broken",
          notifyCustomer: false,
          refund: "now",
          expectedRefundMinor: 2500,
        },
      ],
    ]);
    const paths = revalidatePath.mock.calls.map(([path]) => String(path));
    expect(paths).toEqual(["/orders", "/orders/order-1", "/orders/order-1/returns"]);
  });

  it("without a refund there is no sum, and an empty note is not sent", async () => {
    await act({ refund: "later", expectedRefundMinor: "", note: " " });
    expect(cancelOrder.mock.calls[0]?.[1]).toEqual({
      attemptId: FORM.attemptId,
      reason: "inventory",
      notifyCustomer: false,
      refund: "later",
    });
  });

  it.each([
    ["no reason", { reason: "" }],
    ["an unknown reason", { reason: "bored" }],
    ["a refund without its sum", { expectedRefundMinor: "" }],
    ["a sum without a refund", { refund: "none" }],
    ["a bad attempt", { attemptId: "1" }],
    ["a long note", { note: "x".repeat(501) }],
    ["no answer about the mail", { notifyCustomer: "" }],
  ])("%s: nothing is sent", async (_what, fields) => {
    expect(await act(fields)).toMatchObject({ status: "error", sent: false });
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it("another account, or none named: nothing is sent", async () => {
    readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-2" });
    expect(await act()).toMatchObject({ message: en.returnGuard.accountChanged, sent: false });
    expect(await act({ pagePrincipalId: "" })).toMatchObject({
      message: en.returnGuard.reloadRequired,
      sent: false,
    });
    expect(cancelOrder).not.toHaveBeenCalled();
  });

  it.each([
    ["ORDER_ALREADY_CANCELLED", k.alreadyCancelled, "clear"],
    ["ORDER_NOT_CANCELLABLE", k.notCancellable, "clear_if_new"],
    ["ORDER_ALREADY_SHIPPED", k.blockedShipped, "clear_if_new"],
    ["CARRIER_LABEL_ACTIVE", k.blockedLabel, "clear_if_new"],
    ["REFUND_AMOUNT_CHANGED", k.amountChanged, "clear_if_new"],
    ["REFUND_UNCONFIRMED", k.refundUnconfirmed, "clear_if_new"],
    ["NOT_REFUNDABLE", k.amountChanged, "clear_if_new"],
    [undefined, k.lost, "keep"],
  ])("409 %s", async (code, message, pending) => {
    cancelOrder.mockResolvedValue(conflict(code));
    expect(await act()).toMatchObject({ status: "error", message, pending });
    // what stood in the way is read again
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  });

  it("no answer, a broken one, and a server that could not: the attempt is kept", async () => {
    cancelOrder.mockRejectedValueOnce(new Error("network"));
    expect(await act()).toMatchObject({ message: k.lost, pending: "keep" });
    cancelOrder.mockResolvedValueOnce({ outcome: "error", message: "x" });
    expect(await act()).toMatchObject({ message: k.lost, pending: "keep" });
    cancelOrder.mockResolvedValueOnce({
      outcome: "error",
      message: "x",
      code: "ORDER_CANCEL_UNAVAILABLE",
    });
    expect(await act()).toMatchObject({ message: k.unavailable, pending: "keep" });
  });

  it("an API without the route: said, and nothing was cancelled", async () => {
    cancelOrder.mockResolvedValue({ outcome: "not_found" });
    expect(await act()).toMatchObject({ message: k.outdated });
  });

  it("not allowed", async () => {
    cancelOrder.mockResolvedValue({ outcome: "forbidden" });
    expect(await act()).toMatchObject({ message: en.formErrors.forbidden });
  });
});
