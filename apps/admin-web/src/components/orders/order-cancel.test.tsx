import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installStorage } from "@/components/orders/returns/test-harness";
import type { OrderCancelFacts, OrderCancelState } from "@/lib/orders/cancel";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

const mocks = vi.hoisted(() => ({ cancelOrderAction: vi.fn(), advanceOrderAction: vi.fn() }));
vi.mock("@/app/orders/cancel-actions", () => ({ cancelOrderAction: mocks.cancelOrderAction }));
vi.mock("@/app/orders/actions", () => ({
  advanceOrderAction: mocks.advanceOrderAction,
  refundOrderAction: vi.fn(),
  archiveOrderAction: vi.fn(),
  unarchiveOrderAction: vi.fn(),
}));
const { OrderMoreActions } = await import("./order-header-actions");

const k = en.orderCancel;
const FACTS: OrderCancelFacts = {
  allowed: true,
  shippedUnpaid: false,
  money: { kind: "choose", balanceMinor: 2500 },
  currency: "EGP",
  provider: "paymob",
};
const menu = (over: Partial<OrderCancelFacts> = {}, t: Dictionary = en) => (
  <OrderMoreActions
    orderId="order-1"
    canArchive={false}
    canCancel
    archived={false}
    cancel={{ ...FACTS, ...over }}
    identity={{ tenantId: "tenant-1", principalId: "staff-1" }}
    locale={t === ar ? "ar" : "en"}
    t={t}
  />
);
const item = (t: Dictionary = en) =>
  screen.queryByRole("button", { name: t.orderPage.cancelOrder });
const open = () => {
  fireEvent.click(item() as HTMLElement);
  return screen.getByRole("dialog");
};
const press = async () => {
  await act(async () => {
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: en.orderPage.cancelOrder }),
    );
  });
  // the answer on screen, inside the dialog or after it
  await waitFor(() => {
    const said = screen.queryByRole("alert") ?? screen.queryByRole("status");
    expect(said?.textContent).toBeTruthy();
  });
};
const choose = (reason = "inventory") =>
  fireEvent.change(screen.getByLabelText(k.reason), { target: { value: reason } });
const sent = (call = 0) =>
  Object.fromEntries((mocks.cancelOrderAction.mock.calls[call]?.[1] as FormData).entries());
const cancelled = (refund: Extract<OrderCancelState, { status: "cancelled" }>["refund"]) => ({
  status: "cancelled",
  refund,
});
const lost = {
  status: "error",
  message: k.lost,
  fieldErrors: {},
  kind: "unknown",
  sent: true,
  pending: "keep",
};

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  installStorage();
  mocks.cancelOrderAction.mockResolvedValue(cancelled({ state: "none" }));
});

describe("Cancel order (wave 3b-3)", () => {
  it("asks for a reason first; the refund and the mail are on by default", async () => {
    render(menu());
    const dialog = open();
    const go = within(dialog).getByRole("button", { name: en.orderPage.cancelOrder });
    expect(go).toBeDisabled();
    choose();
    expect(go).toBeEnabled();
    fireEvent.change(screen.getByLabelText(k.note), { target: { value: "broken" } });
    await press();
    expect(sent()).toMatchObject({
      orderId: "order-1",
      reason: "inventory",
      note: "broken",
      notifyCustomer: "true",
      refund: "now",
      expectedRefundMinor: "2500",
      pageTenantId: "tenant-1",
      pagePrincipalId: "staff-1",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.advanceOrderAction).not.toHaveBeenCalled();
  });

  it("later, and without a mail", async () => {
    render(menu());
    open();
    choose();
    fireEvent.click(screen.getByLabelText(k.later));
    fireEvent.click(screen.getByLabelText(k.notify));
    await press();
    expect(sent()).toMatchObject({ refund: "later", notifyCustomer: "false" });
    expect(sent()).not.toHaveProperty("expectedRefundMinor");
  });

  it.each([
    ["none", { kind: "none" }, "none", k.moneyNone],
    ["nothing left", { kind: "nothing_left" }, "none", k.moneyNothingLeft],
    ["unconfirmed", { kind: "unconfirmed" }, "later", k.moneyUnconfirmed],
    ["unlinked", { kind: "unlinked" }, "later", k.moneyUnlinked],
  ] as const)("%s: no choice, and it says why", async (_what, money, refund, words) => {
    render(menu({ money }));
    const dialog = open();
    expect(within(dialog).queryByRole("radio")).toBeNull();
    expect(dialog).toHaveTextContent(words);
    choose();
    await press();
    expect(sent()).toMatchObject({ refund });
    expect(sent()).not.toHaveProperty("expectedRefundMinor");
  });

  it("cash is returned by hand, and a parcel that left does not come back by this", () => {
    render(menu({ provider: "cod" }));
    expect(open()).toHaveTextContent(en.orderPage.confirmRefundCash);
    fireEvent.click(screen.getByLabelText(k.later));
    expect(screen.getByRole("dialog")).not.toHaveTextContent(en.orderPage.confirmRefundCash);
    expect(screen.getByRole("dialog")).not.toHaveTextContent(k.shippedUnpaid);
  });
  it("says that the parcel left", () => {
    render(menu({ shippedUnpaid: true, money: { kind: "none" } }));
    expect(open()).toHaveTextContent(k.shippedUnpaid);
  });

  it.each([
    [{ state: "none" }, k.done],
    [{ state: "later" }, k.doneLater],
    [{ state: "refunded", amountMinor: 2500, currency: "EGP" }, "EGP 25.00"],
    [{ state: "unconfirmed" }, k.doneUnconfirmed],
    [{ state: "refused" }, k.doneRefused],
  ] as const)("says what became of the money: %o", async (refund, words) => {
    mocks.cancelOrderAction.mockResolvedValue(cancelled(refund));
    render(menu());
    open();
    choose();
    await press();
    expect(screen.getByRole("status").textContent?.replace(/\u00a0/g, " ")).toContain(words);
  });

  it("a lost answer: pressing again is the same cancellation, also with other words", async () => {
    mocks.cancelOrderAction.mockResolvedValueOnce(lost).mockRejectedValueOnce(new Error("away"));
    const { unmount } = render(menu());
    open();
    choose();
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(k.lost);
    choose("fraud");
    await press();
    expect(screen.getByRole("alert")).toHaveTextContent(k.lost);
    unmount();
    render(menu());
    open();
    choose();
    await press();
    const ids = [0, 1, 2].map((call) => sent(call)["attemptId"]);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("the money changed after a refusal: what was reviewed is not sent again", async () => {
    mocks.cancelOrderAction.mockResolvedValue({ ...lost, message: k.amountChanged });
    const { rerender } = render(menu());
    open();
    choose();
    await press();
    rerender(menu({ money: { kind: "choose", balanceMinor: 1000 } }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(k.amountChanged);
    expect(within(dialog).getByRole("button", { name: en.orderPage.cancelOrder })).toBeDisabled();
  });

  it("keeping the order sends nothing, and the next time starts empty", () => {
    render(menu());
    open();
    choose();
    fireEvent.click(screen.getByRole("button", { name: k.keep }));
    expect(screen.queryByRole("dialog")).toBeNull();
    open();
    expect(screen.getByLabelText(k.reason)).toHaveValue("");
    expect(mocks.cancelOrderAction).not.toHaveBeenCalled();
  });

  it.each([
    ["shipped", k.blockedShipped],
    ["label", k.blockedLabel],
  ])("%s: it cannot be pressed, and says why", (blockedBy, words) => {
    render(menu({ allowed: false, blockedBy }));
    expect(item()).toBeDisabled();
    expect(item()).toHaveAccessibleDescription(words);
  });

  it("over, or unreadable: not offered", () => {
    const { rerender } = render(menu({ allowed: false, blockedBy: "closed" }));
    expect(item()).toBeNull();
    rerender(menu({ allowed: false }));
    expect(item()).toBeNull();
  });

  it("the answer outlives the button, which goes with the order's new status", async () => {
    const { rerender } = render(menu());
    open();
    choose();
    await press();
    rerender(menu({ allowed: false, blockedBy: "closed" }));
    expect(item()).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(k.done);
  });

  it("in Arabic", () => {
    render(menu({}, ar));
    fireEvent.click(item(ar) as HTMLElement);
    expect(screen.getByLabelText(ar.orderCancel.reason)).toBeInTheDocument();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(/\{\w+\}/);
  });
});
