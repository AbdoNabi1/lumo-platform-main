import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

const { settleRefund, checkRefund, revalidatePath, readSession } = vi.hoisted(() => ({
  settleRefund: vi.fn(),
  checkRefund: vi.fn(),
  revalidatePath: vi.fn(),
  readSession: vi.fn(),
}));
vi.mock("@/lib/api/payments", () => ({ settleRefund, checkRefund }));
vi.mock("@/lib/auth/session", () => ({ readSession }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { checkRefundAction, settleRefundAction } = await import("./refund-actions");

const FORM = {
  orderId: "order-1",
  paymentIntentId: "intent-1",
  refundId: "refund-1",
  outcome: "not_paid",
  note: "  not on the dashboard  ",
  pageTenantId: "tenant-1",
  pagePrincipalId: "staff-1",
};
const form = (fields: Partial<Record<keyof typeof FORM, string>> = {}) => {
  const data = new FormData();
  for (const [name, value] of Object.entries({ ...FORM, ...fields })) data.set(name, value);
  return data;
};
const idle = { status: "idle" } as const;
const RUNS = [
  ["settle", settleRefundAction, settleRefund],
  ["check", checkRefundAction, checkRefund],
] as const;

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-1" });
});

describe.each(RUNS)("%s an unconfirmed refund", (_name, action, api) => {
  it.each(["completed", "refused", "unconfirmed"] as const)(
    "answers what the API found: %s",
    async (state) => {
      api.mockResolvedValue({
        outcome: "ok",
        data: { refundId: "refund-1", state, settledBy: "provider" },
      });
      expect(await action(idle, form())).toEqual({
        status: "settled",
        refundId: "refund-1",
        state,
        settledBy: "provider",
      });
      for (const path of ["/orders", "/orders/order-1", "/orders/order-1/returns"]) {
        expect(revalidatePath).toHaveBeenCalledWith(path);
      }
    },
  );

  it.each([
    [
      { outcome: "conflict", message: "server text", code: "REFUND_NOT_SETTLEABLE" },
      "notSettleable",
    ],
    [{ outcome: "conflict", message: "server text" }, "lost"],
    [{ outcome: "error", message: "server text", status: 500 }, "lost"],
  ] as const)("%j is an error in our words", async (answer, key) => {
    api.mockResolvedValue(answer);
    expect(await action(idle, form())).toEqual({
      status: "error",
      message: en.refundState[key],
    });
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  });

  it("not allowed, and a lost answer", async () => {
    api.mockResolvedValue({ outcome: "forbidden" });
    expect(await action(idle, form())).toMatchObject({ message: en.formErrors.forbidden });
    revalidatePath.mockClear();
    api.mockRejectedValue(new Error("hunter2"));
    expect(await action(idle, form())).toEqual({
      status: "error",
      message: en.refundState.lost,
    });
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  });

  it("calls nothing for another account, no account, or an unnamed refund", async () => {
    readSession.mockResolvedValueOnce({ tenantId: "tenant-1", principalId: "staff-2" });
    const refused = [
      await action(idle, form()),
      await action(idle, form({ pagePrincipalId: "" })),
      await action(idle, form({ orderId: "" })),
      await action(idle, form({ paymentIntentId: "" })),
      await action(idle, form({ refundId: "" })),
    ];
    expect(refused.map((state) => state.status)).toEqual(refused.map(() => "error"));
    expect(api).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("what staff say about it", () => {
  it.each(["paid", "not_paid"] as const)("sends %s with the trimmed note", async (outcome) => {
    settleRefund.mockResolvedValue({ outcome: "forbidden" });
    await settleRefundAction(idle, form({ outcome }));
    expect(settleRefund).toHaveBeenCalledWith(
      "intent-1",
      "refund-1",
      { outcome, note: "not on the dashboard" },
      expect.any(String),
    );
  });

  it.each([{ note: "   " }, { note: "x".repeat(501) }, { outcome: "maybe" }])(
    "sends nothing for %j",
    async (fields) => {
      expect((await settleRefundAction(idle, form(fields))).status).toBe("error");
      expect(settleRefund).not.toHaveBeenCalled();
    },
  );
});
