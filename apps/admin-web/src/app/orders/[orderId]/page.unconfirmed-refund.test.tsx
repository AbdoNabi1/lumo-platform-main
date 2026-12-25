import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installStorage, type FakeStorage } from "@/components/orders/returns/test-harness";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/** Wave 3b-2a: the real order page with a refund nobody knows the end of; only the other cards are stand-ins. */
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  role: "admin" as string,
  locale: "en",
  refundOrderAction: vi.fn(),
  checkRefundAction: vi.fn(),
  settleRefundAction: vi.fn(),
}));
vi.mock("@/lib/api/orders", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchOrder: mocks.fetchOrder,
}));
vi.mock("@/app/orders/actions", () => ({
  advanceOrderAction: vi.fn(),
  archiveOrderAction: vi.fn(),
  unarchiveOrderAction: vi.fn(),
  markOrderPaidAction: vi.fn(),
  requestFulfillmentAction: vi.fn(),
  requestPaymentCaptureAction: vi.fn(),
  refundOrderAction: mocks.refundOrderAction,
}));
vi.mock("@/app/orders/refund-actions", () => ({
  checkRefundAction: mocks.checkRefundAction,
  settleRefundAction: mocks.settleRefundAction,
}));
vi.mock("@/lib/api/store-settings", () => ({
  storeSettingsOrDefaults: async () => ({ timezone: "Africa/Cairo" }),
}));
vi.mock("@/lib/auth/session", () => ({
  readSession: async () => ({
    roles: [mocks.role],
    tenantId: "tenant-1",
    principalId: "staff-1",
  }),
  highestRole: (roles: readonly string[]) => roles[0],
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: mocks.locale }) }),
}));
vi.mock("@/lib/api/carrier-shipments", () => ({
  fetchOrderCarrierShipment: async () => ({ outcome: "error" }),
}));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
const none = vi.hoisted(() => () => null);
vi.mock("@/components/orders/order-items-card", () => ({ OrderItemsCard: none }));
vi.mock("@/components/orders/order-fulfilment-section", () => ({ OrderFulfilmentSection: none }));
vi.mock("@/components/orders/order-mark-shipped-card", () => ({ OrderMarkShippedCard: none }));
vi.mock("@/components/orders/order-carrier-card", () => ({ OrderCarrierCard: none }));
vi.mock("@/components/orders/order-payment-card", () => ({
  OrderPaymentCard: none,
  OrderPaymentCardSkeleton: none,
}));
vi.mock("@/components/orders/order-timeline", () => ({ OrderTimeline: none }));
vi.mock("@/components/orders/order-notes-card", () => ({ OrderNotesCard: none }));
vi.mock("@/components/orders/order-tags-card", () => ({ OrderTagsCard: none }));
vi.mock("@/components/orders/order-customer-card", () => ({
  OrderCustomerCard: none,
  OrderCustomerCardSkeleton: none,
}));
vi.mock("@/components/orders/order-addresses-card", () => ({
  OrderShippingAddressCard: none,
  OrderBillingAddressCard: none,
}));
vi.mock("@/components/orders/order-returns-card", () => ({
  OrderReturnsCard: none,
  OrderReturnsCardSkeleton: none,
}));
vi.mock("@/components/orders/order-shipping-card", () => ({
  OrderShippingCard: none,
  OrderShippingCardSkeleton: none,
}));

const { default: OrderDetailPage } = await import("./page");

const ORDER_ID = "0a000000-0000-4000-8000-00000000000a";
const REFUND = {
  refundId: "0b000000-0000-4000-8000-00000000000b",
  amountMinor: 1050,
  currency: "EGP",
  sentAt: "2026-12-24T08:00:00.000Z",
  provider: "paymob",
  canSettle: true,
};
const order = (over: Record<string, unknown> = {}) => ({
  id: ORDER_ID,
  orderNumber: "1001",
  status: "paid",
  createdAt: "2026-12-20T08:00:00.000Z",
  paymentStatus: "paid",
  fulfillmentStatus: "unfulfilled",
  currency: "EGP",
  totalMinor: 1050,
  paymentProvider: "paymob",
  paymentRef: "0c000000-0000-4000-8000-00000000000c",
  refundable: true,
  canRefund: true,
  refundableBalanceMinor: 1050,
  items: [],
  history: [],
  shippingAddress: null,
  billingAddress: null,
  ...over,
});
/** Without a linked payment the older confirm dialog is still what Refund opens. */
const unlinked = (over: Record<string, unknown> = {}) => order({ paymentRef: null, ...over });
const unconfirmed = (over: Record<string, unknown> = {}) =>
  order({
    canRefund: false,
    refundableBalanceMinor: 0,
    refundedMinor: 0,
    unconfirmedRefund: { ...REFUND, ...over },
  });

/**
 * The page without its async parts. The server resolves those before the browser sees them; a client render suspends on
 * them for good, and then no later update of the page is ever shown.
 */
function clientParts(node: ReactNode): ReactNode {
  return Children.map(node, (child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return child;
    if (typeof child.type === "function" && child.type.constructor.name === "AsyncFunction") {
      return null;
    }
    const { children } = child.props;
    return children === undefined ? child : cloneElement(child, {}, clientParts(children));
  });
}

async function page(facts: unknown) {
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: facts });
  return clientParts(await OrderDetailPage({ params: Promise.resolve({ orderId: ORDER_ID }) }));
}
async function show(facts: unknown) {
  const view = render(await page(facts));
  return { ...view, again: async (next: unknown) => view.rerender(await page(next)) };
}
const settled = (state: string, settledBy = "staff") => ({
  status: "settled",
  refundId: REFUND.refundId,
  state,
  settledBy,
});
const card = (t: Dictionary = en) => screen.queryByRole("region", { name: t.refundState.title });
const button = (name: string) => screen.queryByRole("button", { name });
const posted = (action: { mock: { calls: unknown[][] } }) =>
  Object.fromEntries(action.mock.calls[0]?.[1] as FormData);

let storage: FakeStorage;
beforeEach(() => {
  expect.hasAssertions();
  storage = installStorage();
  mocks.role = "admin";
  mocks.locale = "en";
  for (const mock of [mocks.refundOrderAction, mocks.checkRefundAction, mocks.settleRefundAction]) {
    mock.mockReset();
  }
});
afterEach(cleanup);

describe("cancelling the order (wave 3b-3)", () => {
  const cancel = { allowed: true, paid: true, shippedUnpaid: false };
  it.each([
    ["admin", true],
    ["operator", true],
    ["viewer", false],
  ])("%s: offered %s", async (role, offered) => {
    mocks.role = role;
    await show(order({ cancel }));
    expect(button(en.orderPage.cancelOrder) !== null).toBe(offered);
  });

  it("the page says who did it, on the shop's own day, and that the money is still owed", async () => {
    const at = "2026-12-24T23:30:00.000Z";
    const cancellation = {
      reason: "customer",
      note: null,
      staffName: "Ahmed",
      notifyCustomer: true,
      at,
    };
    await show(order({ status: "cancelled", cancel: { ...cancel, allowed: false }, cancellation }));
    const region = screen.getByRole("region", { name: en.orderCancel.cardTitle });
    expect(region).toHaveTextContent("Ahmed cancelled this order on December 25, 2026.");
    expect(region).toHaveTextContent("10.50");
  });
});

describe("the card", () => {
  it.each([
    ["en", en, "EGP"],
    ["ar", ar, "ج.م"],
  ] as const)(
    "says how much, to whom and when, and takes both Refunds away: %s",
    async (locale, t, money) => {
      mocks.locale = locale;
      await show(unconfirmed());
      const text = card(t)?.textContent ?? "";
      expect(text).toContain(money);
      // the provider by its own name: this is about its dashboard, not about how the customer paid
      expect(text).toContain("Paymob");
      expect(text).not.toContain(t.orderPage.paymentMethodName.paymob);
      expect(text).toContain(locale === "en" ? "December 24, 2026" : "ديسمبر");
      expect(text).not.toContain("{");
      expect(document.body.textContent).not.toMatch(/0[abc]000000-/);
      expect(button(t.orderPage.refund)).toBeNull();
      expect(button(t.orderLifecycle.refund)).toBeNull();
      expect(screen.queryByRole("link", { name: t.orderPage.refund })).toBeNull();
    },
  );

  it("a viewer is offered no Refund that could only lead to a locked page", async () => {
    mocks.role = "viewer";
    await show(order());
    expect(screen.queryByRole("link", { name: en.orderPage.refund })).toBeNull();
    expect(screen.queryByRole("button", { name: en.orderPage.refund })).toBeNull();
  });

  it("is not there without one, and both Refunds go to the refund page", async () => {
    await show(order());
    expect(card()).toBeNull();
    const links = screen.getAllByRole("link", { name: en.orderPage.refund });
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      `/orders/${ORDER_ID}/refund`,
      `/orders/${ORDER_ID}/refund`,
    ]);
  });

  it.each([
    ["admin", true, { check: true, settle: true, say: null }],
    ["admin", false, { check: true, settle: false, say: en.refundState.adminLater }],
    ["operator", true, { check: false, settle: false, say: en.refundState.adminOnly }],
    ["viewer", true, { check: false, settle: false, say: en.refundState.adminOnly }],
  ])("%s, canSettle %s: %j", async (role, canSettle, expected) => {
    mocks.role = role;
    await show(unconfirmed({ canSettle }));
    expect(button(en.refundState.checkAgain) !== null).toBe(expected.check);
    expect(button(en.refundState.paid) !== null).toBe(expected.settle);
    expect(button(en.refundState.notPaid) !== null).toBe(expected.settle);
    for (const line of [en.refundState.adminLater, en.refundState.adminOnly]) {
      expect(screen.queryByText(line) !== null).toBe(line === expected.say);
    }
  });
});

describe("Check again", () => {
  it("asks once about this refund, never refunds, and says it is still not confirmed", async () => {
    mocks.checkRefundAction.mockResolvedValue(settled("unconfirmed", "none"));
    await show(unconfirmed());
    const press = button(en.refundState.checkAgain)!;
    press.focus();
    act(() => {
      press.click();
      press.click();
    });
    expect(await screen.findByText(en.refundState.still)).toBeInTheDocument();
    expect(mocks.checkRefundAction).toHaveBeenCalledTimes(1);
    expect(posted(mocks.checkRefundAction)).toEqual({
      orderId: ORDER_ID,
      paymentIntentId: "0c000000-0000-4000-8000-00000000000c",
      refundId: REFUND.refundId,
      pageTenantId: "tenant-1",
      pagePrincipalId: "staff-1",
    });
    expect(mocks.refundOrderAction).not.toHaveBeenCalled();
    expect(mocks.settleRefundAction).not.toHaveBeenCalled();
    expect(button(en.refundState.checkAgain)).toHaveFocus();
    expect(card()).not.toBeNull();
  });

  it("paid: the card goes, the result stays, and focus goes to the order", async () => {
    mocks.checkRefundAction.mockResolvedValue(settled("completed", "provider"));
    const { again } = await show(unconfirmed());
    const press = button(en.refundState.checkAgain)!;
    press.focus();
    fireEvent.click(press);
    await screen.findByText(en.refundState.confirmedPaid);
    await again(order({ canRefund: false, refundableBalanceMinor: 0 }));
    expect(card()).toBeNull();
    expect(screen.getByText(en.refundState.confirmedPaid)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveFocus();
  });

  it("a lost answer is said, and it can be asked again", async () => {
    mocks.checkRefundAction.mockRejectedValueOnce(new Error("gone"));
    await show(unconfirmed());
    fireEvent.click(button(en.refundState.checkAgain)!);
    expect(await screen.findByText(en.refundState.lost)).toBeInTheDocument();
    mocks.checkRefundAction.mockResolvedValueOnce(settled("unconfirmed", "none"));
    fireEvent.click(button(en.refundState.checkAgain)!);
    expect(await screen.findByText(en.refundState.still)).toBeInTheDocument();
    expect(screen.queryByText(en.refundState.lost)).toBeNull();
  });
});

describe("an admin says what happened", () => {
  const CHOICES = [
    ["paid", en.refundState.paid, en.refundState.paidTitle, en.refundState.paidWarning],
    [
      "not_paid",
      en.refundState.notPaid,
      en.refundState.notPaidTitle,
      en.refundState.notPaidWarning,
    ],
  ] as const;

  async function open(trigger: string) {
    fireEvent.click(button(trigger)!);
    const dialog = within(await screen.findByRole("dialog"));
    return {
      note: dialog.getByLabelText(en.refundState.noteLabel),
      confirm: dialog.getByRole("button", { name: trigger }),
      cancel: dialog.getByRole("button", { name: en.refundState.cancel }),
    };
  }

  it.each(CHOICES)(
    "%s: asks first, needs a note, sends that answer",
    async (outcome, trigger, title, warning) => {
      mocks.settleRefundAction.mockResolvedValue(
        settled(outcome === "paid" ? "completed" : "refused"),
      );
      await show(unconfirmed());
      const { note, confirm, cancel } = await open(trigger);
      const dialog = screen.getByRole("dialog", { name: title });
      const described = document.getElementById(dialog.getAttribute("aria-describedby") ?? "");
      expect(described?.textContent).toContain(warning.split("{")[0]);
      expect(described?.textContent).not.toContain("{");
      await waitFor(() => expect(cancel).toHaveFocus());
      expect(note).toHaveAttribute("maxlength", "500");
      expect(confirm).toBeDisabled();
      fireEvent.change(note, { target: { value: "   " } });
      expect(confirm).toBeDisabled();
      fireEvent.change(note, { target: { value: "saw it" } });
      fireEvent.click(confirm);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(mocks.settleRefundAction).toHaveBeenCalledTimes(1);
      expect(posted(mocks.settleRefundAction)).toMatchObject({
        refundId: REFUND.refundId,
        outcome,
        note: "saw it",
      });
      const said = outcome === "paid" ? "confirmedPaid" : "confirmedNotPaid";
      expect(await screen.findByText(en.refundState[said])).toBeInTheDocument();
    },
  );

  it("Escape sends nothing and gives focus back", async () => {
    await show(unconfirmed());
    await open(en.refundState.notPaid);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button(en.refundState.notPaid)).toHaveFocus());
    expect(mocks.settleRefundAction).not.toHaveBeenCalled();
  });

  it("the provider's answer wins, and the screen says that, not what was chosen", async () => {
    mocks.settleRefundAction.mockResolvedValue(settled("completed", "provider"));
    await show(unconfirmed());
    const { note, confirm } = await open(en.refundState.notPaid);
    fireEvent.change(note, { target: { value: "not there" } });
    fireEvent.click(confirm);
    const said = await screen.findByText(en.refundState.confirmedPaid, { exact: false });
    expect(said).toHaveTextContent("answered, so its answer was saved.");
    expect(screen.queryByText(en.refundState.confirmedNotPaid)).toBeNull();
  });

  it("belongs to the refund it was opened for: another one closes it and sends nothing", async () => {
    const { again } = await show(unconfirmed());
    const { note } = await open(en.refundState.paid);
    fireEvent.change(note, { target: { value: "saw it" } });
    await again(unconfirmed({ refundId: "0d000000-0000-4000-8000-00000000000d" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.settleRefundAction).not.toHaveBeenCalled();
    expect((await open(en.refundState.paid)).note).toHaveValue("");
  });

  it("a refusal is said in the dialog, and a corrected press goes out", async () => {
    mocks.settleRefundAction.mockResolvedValueOnce({
      status: "error",
      message: en.refundState.notSettleable,
    });
    await show(unconfirmed());
    const { note, confirm } = await open(en.refundState.paid);
    fireEvent.change(note, { target: { value: "saw it" } });
    fireEvent.click(confirm);
    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert).toHaveTextContent(en.refundState.notSettleable);
    mocks.settleRefundAction.mockResolvedValueOnce(settled("completed"));
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.settleRefundAction).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["refused", 0],
    ["unconfirmed", 1],
  ])("%s: the saved attempt of this tab is dropped only once it is over", async (state, left) => {
    storage.setItem(
      `morbeh.returns.pending.v1:${JSON.stringify(["tenant-1", "staff-1", ORDER_ID, null, "order-refund", null])}`,
      "saved",
    );
    mocks.checkRefundAction.mockResolvedValue(settled(state, "provider"));
    await show(unconfirmed());
    fireEvent.click(button(en.refundState.checkAgain)!);
    await screen.findByText(
      state === "refused" ? en.refundState.confirmedNotPaid : en.refundState.still,
    );
    expect(storage.data.size).toBe(left);
  });
});

describe("what is said does not outlive what it is about", () => {
  it('"not paid" goes once a later refund is paid; "paid" stays', async () => {
    mocks.checkRefundAction.mockResolvedValueOnce(settled("refused", "provider"));
    const { again } = await show(unconfirmed({}));
    fireEvent.click(button(en.refundState.checkAgain)!);
    await screen.findByText(en.refundState.confirmedNotPaid);
    await again(order({ refundedMinor: 0 }));
    expect(screen.getByText(en.refundState.confirmedNotPaid)).toBeInTheDocument();
    await again(order({ refundedMinor: 1050, canRefund: false, refundableBalanceMinor: 0 }));
    expect(screen.queryByText(en.refundState.confirmedNotPaid)).toBeNull();
  });

  it("an order that cannot be read after a refund still says to check it", async () => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "error", message: "down" });
    render(await OrderDetailPage({ params: Promise.resolve({ orderId: ORDER_ID }) }));
    expect(screen.getByText(en.orderDetail.error)).toBeInTheDocument();
    expect(screen.getByText(en.returnScreen.refundUnread)).toBeInTheDocument();
  });
});

describe("Refund, then not confirmed", () => {
  const SENT = {
    status: "error",
    message: en.refundState.justSent,
    fieldErrors: {},
    kind: "unknown",
    sent: true,
    pending: "keep",
  };

  it("says so before the page is read again; then the card has the focus and says it alone", async () => {
    mocks.refundOrderAction.mockResolvedValue(SENT);
    const { again } = await show(unlinked());
    fireEvent.click(screen.getAllByRole("button", { name: en.orderPage.refund })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: en.orderRefundDialog.confirm }));
    expect(await screen.findByText(en.refundState.justSent)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(posted(mocks.refundOrderAction)).toMatchObject({
      pageTenantId: "tenant-1",
      pagePrincipalId: "staff-1",
    });

    await again(unconfirmed());
    expect(card()).not.toBeNull();
    expect(screen.queryByText(en.refundState.justSent)).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: en.refundState.title })).toHaveFocus(),
    );

    // settled as not paid: Refund is back, without the old message
    await again(unlinked());
    expect(screen.getAllByRole("button", { name: en.orderPage.refund })).toHaveLength(2);
    expect(screen.queryByText(en.refundState.justSent)).toBeNull();
  });

  it.each([
    ["the header", 0],
    ["Advanced", 1],
  ])(
    "the card arriving under the open dialog of %s closes it and takes the focus",
    async (_name, at) => {
      let answer: (value: unknown) => void = () => undefined;
      mocks.refundOrderAction.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const { again } = await show(unlinked());
      fireEvent.click(screen.getAllByRole("button", { name: en.orderPage.refund })[at]!);
      fireEvent.click(await screen.findByRole("button", { name: en.orderRefundDialog.confirm }));
      await waitFor(() => expect(mocks.refundOrderAction).toHaveBeenCalledTimes(1));
      await again(unconfirmed());
      await act(async () => answer(SENT));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole("heading", { name: en.refundState.title })).toHaveFocus(),
      );
    },
  );

  it("an open question about a refund is taken away when another one turns out unconfirmed", async () => {
    const { again } = await show(unlinked());
    fireEvent.click(screen.getAllByRole("button", { name: en.orderPage.refund })[0]!);
    await screen.findByRole("dialog");
    await again(unconfirmed());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.refundOrderAction).not.toHaveBeenCalled();
  });
});
