import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

const { refundOrderUnits, revalidatePath, readSession } = vi.hoisted(() => ({
  refundOrderUnits: vi.fn(),
  revalidatePath: vi.fn(),
  readSession: vi.fn(),
}));
vi.mock("@/lib/api/order-refunds", () => ({ refundOrderUnits }));
vi.mock("@/lib/api/payments", () => ({ settleRefund: vi.fn(), checkRefund: vi.fn() }));
vi.mock("@/lib/auth/session", () => ({ readSession }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { refundUnitsAction } = await import("./refund-actions");

const LINE = {
  orderItemId: "0b000000-0000-4000-8000-00000000000b",
  from: "unfulfilled",
  quantity: 2,
};
const FORM = {
  orderId: "order-1",
  attemptId: "0d000000-0000-4000-8000-00000000000d",
  amountMinor: "2500",
  shippingMinor: "500",
  currency: "EGP",
  lines: JSON.stringify([LINE]),
  reason: "  torn  ",
  notifyCustomer: "false",
  pageTenantId: "tenant-1",
  pagePrincipalId: "staff-1",
};
const act = (fields: Partial<Record<keyof typeof FORM, string>> = {}) => {
  const data = new FormData();
  for (const [name, value] of Object.entries({ ...FORM, ...fields })) data.set(name, value);
  return refundUnitsAction({ status: "idle" }, data);
};
const PAID = { outcome: "ok", data: { refundId: "r-1", refundedMinor: 2500 } };
const conflict = (code?: string) => ({ outcome: "conflict", message: "server text", code });

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-1" });
});

describe("refundUnitsAction", () => {
  it("sends exactly what was chosen, and only a paid answer is a success", async () => {
    refundOrderUnits.mockResolvedValue(PAID);
    expect(await act()).toEqual({ status: "success" });
    expect(refundOrderUnits.mock.calls).toEqual([
      [
        "order-1",
        {
          attemptId: FORM.attemptId,
          amountMinor: 2500,
          currency: "EGP",
          shippingMinor: 500,
          lines: [LINE],
          reason: "torn",
          notifyCustomer: false,
        },
      ],
    ]);
    const paths = revalidatePath.mock.calls.map(([path]) => String(path));
    expect(paths).toEqual(["/orders", "/orders/order-1", "/orders/order-1/returns"]);
  });

  it("sends where the units go back to", async () => {
    refundOrderUnits.mockResolvedValue(PAID);
    const line = { ...LINE, from: "fulfilled", restockItemId: FORM.attemptId };
    await act({ lines: JSON.stringify([line]) });
    expect(refundOrderUnits.mock.calls[0]?.[1]).toMatchObject({ lines: [line] });
  });

  it("no reason is not sent as an empty one", async () => {
    refundOrderUnits.mockResolvedValue(PAID);
    await act({ reason: "  ", notifyCustomer: "true" });
    expect(refundOrderUnits.mock.calls[0]?.[1]).toMatchObject({ notifyCustomer: true });
    expect(refundOrderUnits.mock.calls[0]?.[1]).not.toHaveProperty("reason");
  });

  it.each([
    ["REFUND_REFUSED", en.refundState.refused, "clear", undefined],
    ["REFUND_UNCONFIRMED", en.refundState.anotherUnconfirmed, "clear_if_new", undefined],
    ["NOT_REFUNDABLE", en.refundState.notRefundable, "clear_if_new", undefined],
    ["REFUND_ATTEMPT_MISMATCH", en.refundPage.attemptMismatch, "clear", undefined],
    ["REFUND_QUANTITIES_CHANGED", en.refundPage.quantitiesChanged, "clear_if_new", "lines"],
    ["REFUND_RESTOCK_UNAVAILABLE", en.refundPage.restockUnavailable, "clear_if_new", "lines"],
    ["REFUND_AMOUNT_TOO_HIGH", en.refundPage.amountTooHigh, "clear_if_new", "amountMinor"],
    ["REFUND_SHIPPING_TOO_HIGH", en.refundPage.shippingTooHigh, "clear_if_new", "shippingMinor"],
  ])("409 %s is said in our words", async (code, message, pending, field) => {
    refundOrderUnits.mockResolvedValue(conflict(code));
    expect(await act()).toMatchObject({
      status: "error",
      message,
      kind: "refused",
      pending,
      fieldErrors: field === undefined ? {} : { [field]: message },
    });
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1/refund");
  });

  it.each([
    ["sent, not confirmed", { outcome: "ok", data: { state: "unconfirmed" } }, "justSent"],
    ["paid but not recorded", { outcome: "error", code: "REFUND_NOT_RECORDED" }, "notRecorded"],
    ["a 5xx", { outcome: "error", message: "x", status: 502 }, "lost"],
    ["a 409 without a code", conflict(), "lost"],
  ] as const)("%s: never a success, and the attempt is kept", async (_name, answer, key) => {
    refundOrderUnits.mockResolvedValue(answer);
    expect(await act()).toMatchObject({
      status: "error",
      message: en.refundState[key],
      kind: "unknown",
      pending: "keep",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1/refund");
  });

  it("a lost connection is not known either", async () => {
    refundOrderUnits.mockRejectedValue(new Error("gone"));
    expect(await act()).toMatchObject({ message: en.refundState.lost, pending: "keep" });
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  });

  it("the route is gone: the server needs an update, nothing was refunded", async () => {
    refundOrderUnits.mockResolvedValue({ outcome: "not_found" });
    expect(await act()).toMatchObject({
      message: en.refundPage.outdated,
      kind: "refused",
      pending: "clear_if_new",
    });
  });

  it("not allowed keeps nothing back from another try", async () => {
    refundOrderUnits.mockResolvedValue({ outcome: "forbidden" });
    expect(await act()).toMatchObject({ message: en.formErrors.forbidden, kind: "refused" });
  });

  it.each([
    ["no order", { orderId: "" }],
    ["no attempt", { attemptId: "" }],
    ["a bad attempt", { attemptId: "1" }],
    ["no amount", { amountMinor: "" }],
    ["a zero amount", { amountMinor: "0" }],
    ["a fraction", { amountMinor: "1.5" }],
    ["negative shipping", { shippingMinor: "-1" }],
    ["no currency", { currency: "" }],
    ["lines that are not JSON", { lines: "[" }],
    ["lines that are not a list", { lines: "{}" }],
    ["a line without units", { lines: JSON.stringify([{ ...LINE, quantity: 0 }]) }],
    ["a line from nowhere", { lines: JSON.stringify([{ ...LINE, from: "shipped" }]) }],
    ["a place that is no id", { lines: JSON.stringify([{ ...LINE, restockItemId: "shelf" }]) }],
    ["a long reason", { reason: "x".repeat(501) }],
    ["no word on the customer", { notifyCustomer: "" }],
  ])("%s: refused here, nothing sent", async (_name, fields) => {
    expect(await act(fields)).toMatchObject({ status: "error", kind: "input", sent: false });
    expect(refundOrderUnits).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("another account, or a page that names none, sends nothing", async () => {
    readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-2" });
    expect(await act()).toMatchObject({ message: en.returnGuard.accountChanged, sent: false });
    expect(await act({ pagePrincipalId: "" })).toMatchObject({
      message: en.returnGuard.reloadRequired,
      kind: "reload",
      sent: false,
    });
    expect(refundOrderUnits).not.toHaveBeenCalled();
  });
});
