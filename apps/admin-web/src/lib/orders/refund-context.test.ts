import { beforeEach, describe, expect, it, vi } from "vitest";
import { refundContext, refundLine, REFUND_ORDER_ID } from "./refund-context-fixture";

const { getAdminApi, mutateAdminApi } = vi.hoisted(() => ({
  getAdminApi: vi.fn(),
  mutateAdminApi: vi.fn(),
}));
vi.mock("@/lib/api/client", () => ({ getAdminApi, mutateAdminApi }));
const { fetchRefundContext, refundOrderUnits } = await import("@/lib/api/order-refunds");

const answers = (body: unknown) =>
  getAdminApi.mockImplementation(async (_path: string, valid: (value: unknown) => boolean) =>
    valid(body) ? { outcome: "ok", data: body } : { outcome: "error", message: "shape" },
  );

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
});

describe("fetchRefundContext", () => {
  it("reads this order's context", async () => {
    answers(refundContext());
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({
      outcome: "ok",
      context: refundContext(),
    });
    expect(getAdminApi.mock.calls[0]?.[0]).toBe(`/api/v1/orders/${REFUND_ORDER_ID}/refund-context`);
  });

  it("no such route, or a version this page does not know: the server needs an update", async () => {
    getAdminApi.mockResolvedValue({ outcome: "not_found" });
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({ outcome: "outdated" });
    answers({ ...refundContext(), refundUiVersion: "w9" });
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({ outcome: "outdated" });
  });

  it.each([
    ["another order", { ...refundContext(), orderId: "0c000000-0000-4000-8000-00000000000c" }],
    ["no balance", { ...refundContext(), refundableMinor: undefined }],
    ["a negative limit", refundContext({ lines: [refundLine({ unfulfilled: -1 })] })],
    ["a line without its state", { ...refundContext(), lines: [{ ...refundLine(), exact: 1 }] }],
    [
      "a place without what it can take",
      refundContext({
        lines: [
          {
            ...refundLine(),
            restock: { state: "ready", candidates: [{ itemId: "i", warehouseName: null }] },
          } as never,
        ],
      }),
    ],
    [
      "a stock state this page does not know",
      refundContext({
        lines: [{ ...refundLine(), restock: { state: "soon", candidates: [] } } as never],
      }),
    ],
    ["a broken unconfirmed refund", { ...refundContext(), unconfirmedRefund: {} }],
  ])("%s is an error, never an empty page", async (_name, body) => {
    answers(body);
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({ outcome: "error" });
  });

  it("signed out and unreachable are told apart", async () => {
    getAdminApi.mockResolvedValue({ outcome: "unauthorized" });
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({ outcome: "unauthorized" });
    getAdminApi.mockResolvedValue({ outcome: "error", message: "down" });
    expect(await fetchRefundContext(REFUND_ORDER_ID)).toEqual({ outcome: "error" });
  });
});

describe("refundOrderUnits", () => {
  const body = {
    attemptId: "0d000000-0000-4000-8000-00000000000d",
    amountMinor: 100,
    currency: "EGP",
    shippingMinor: 0,
    lines: [],
    notifyCustomer: true,
  };

  it("posts to the new route only, and takes only a paid or an unconfirmed answer", async () => {
    mutateAdminApi.mockResolvedValue({ outcome: "ok", data: {} });
    await refundOrderUnits(REFUND_ORDER_ID, body);
    const [path, init, valid] = mutateAdminApi.mock.calls[0] as [
      string,
      Record<string, unknown>,
      (value: unknown) => boolean,
    ];
    expect(path).toBe(`/api/v1/orders/${REFUND_ORDER_ID}/refunds`);
    expect(init).toMatchObject({ method: "POST", body });
    expect(valid({ orderId: REFUND_ORDER_ID, refundId: "r", refundedMinor: 100 })).toBe(true);
    expect(valid({ state: "unconfirmed", refundId: "r", amountMinor: 100, currency: "EGP" })).toBe(
      true,
    );
    // what an order without a payment answers on the older route: no money moved here
    expect(valid({ orderId: REFUND_ORDER_ID, status: "refunded" })).toBe(false);
    expect(valid({})).toBe(false);
  });
});
