import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installStorage,
  onlyRecord,
  type FakeStorage,
} from "@/components/orders/returns/test-harness";
import type { RefundContextDto } from "@/lib/orders/refund-context";
import {
  refundContext,
  refundLine,
  REFUND_LINE_ID,
  REFUND_ORDER_ID,
} from "@/lib/orders/refund-context-fixture";
import { refundConflict, refundUnknown, type RefundActionState } from "@/lib/orders/refund-state";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/** Wave 3b-2b: the real refund page and form; only the reads and the action are stand-ins. */
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  fetchRefundContext: vi.fn(),
  refundUnitsAction: vi.fn(),
  push: vi.fn(),
  role: "operator",
  locale: "en",
}));
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/order-refunds", () => ({ fetchRefundContext: mocks.fetchRefundContext }));
vi.mock("@/app/orders/refund-actions", () => ({ refundUnitsAction: mocks.refundUnitsAction }));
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
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: OrderRefundPage } = await import("./page");

const page = () => OrderRefundPage({ params: Promise.resolve({ orderId: REFUND_ORDER_ID }) });
async function show(over: Partial<RefundContextDto> = {}) {
  mocks.fetchRefundContext.mockResolvedValue({ outcome: "ok", context: refundContext(over) });
  const view = render(await page());
  return {
    /** The page is read again under what was typed, as after every answer but a success. */
    again: async (next: Partial<RefundContextDto>) => {
      mocks.fetchRefundContext.mockResolvedValue({ outcome: "ok", context: refundContext(next) });
      view.rerender(await page());
    },
  };
}

const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);
const quantity = (group: "unfulfilled" | "fulfilled", t: Dictionary = en, name = "Toy · Red") =>
  screen.getByLabelText(
    fill(t.refundPage.quantityOf, { item: `${name} (${t.refundPage[group]})` }),
  );
const shipping = (t: Dictionary = en) => screen.getByLabelText(t.refundPage.shippingAmount);
const amount = (t: Dictionary = en) => screen.getByLabelText(t.refundPage.amount);
const notify = () => screen.getByLabelText(en.refundPage.notify);
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const submit = () => screen.getByRole("button", { name: /^Refund/ });
const settled = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

/** Opens the question and answers it; what the dialog then says is up to the test. */
async function ask() {
  fireEvent.click(submit());
  return within(await screen.findByRole("dialog"));
}
async function confirm(answer: RefundActionState | Error) {
  if (answer instanceof Error) mocks.refundUnitsAction.mockRejectedValueOnce(answer);
  else mocks.refundUnitsAction.mockResolvedValueOnce(answer);
  const dialog = await ask();
  fireEvent.click(dialog.getByRole("button", { name: en.refundPage.confirm }));
  return dialog;
}
const posted = (call = 0) =>
  Object.fromEntries(mocks.refundUnitsAction.mock.calls[call]?.[1] as FormData);
const SUCCESS = { status: "success" } as const;

let storage: FakeStorage;
beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  mocks.refundUnitsAction.mockReset();
  storage = installStorage();
  mocks.role = "operator";
  mocks.locale = "en";
  mocks.fetchOrder.mockResolvedValue({
    outcome: "ok",
    order: { id: REFUND_ORDER_ID, orderNumber: "1001", paymentRef: "intent-1" },
  });
});
afterEach(cleanup);

describe("what the page shows", () => {
  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)("both groups, shipping and what is left: %s", async (locale, t) => {
    mocks.locale = locale;
    await show();
    expect(screen.getByRole("heading", { level: 1, name: t.refundPage.title })).toBeInTheDocument();
    expect(quantity("unfulfilled", t)).toHaveValue("");
    expect(quantity("fulfilled", t)).toHaveValue("");
    expect(shipping(t)).toHaveValue("");
    expect(amount(t)).toHaveValue("");
    expect(screen.getByLabelText(t.refundPage.notify)).toBeChecked();
    expect(screen.queryByText(t.refundPage.estimated)).toBeNull();
    expect(document.body.textContent).not.toMatch(/\{\w+\}|0[ab]000000-/);
  });

  it("two variants of one product are told apart", async () => {
    const other = refundLine({
      orderItemId: "0e000000-0000-4000-8000-00000000000e",
      variantTitle: "Blue",
    });
    await show({ lines: [refundLine(), other] });
    expect(quantity("unfulfilled", en, "Toy · Red")).not.toBe(
      quantity("unfulfilled", en, "Toy · Blue"),
    );
  });

  it("says why units cannot be chosen here, and offers no field for them", async () => {
    await show({
      estimated: true,
      lines: [
        refundLine({ unfulfilled: 0, fulfilled: 0, inOpenFulfilment: 2, onReturn: 1 }),
        refundLine({
          orderItemId: "0e000000-0000-4000-8000-00000000000e",
          name: "Cup",
          unfulfilled: 0,
          fulfilled: 0,
          exact: false,
        }),
      ],
    });
    expect(
      screen.getByText(fill(en.refundPage.inOpenFulfilment, { count: "2" })),
    ).toBeInTheDocument();
    expect(screen.getByText(fill(en.refundPage.onReturn, { count: "1" }))).toBeInTheDocument();
    expect(screen.getByText(en.refundPage.reviewHint)).toBeInTheDocument();
    expect(screen.getByText("Cup")).toBeInTheDocument();
    expect(screen.getByText(en.refundPage.estimated)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Quantity to refund/)).toBeNull();
  });

  it("no shipping left: no field for it", async () => {
    await show({ shipping: { paidMinor: 500, refundedMinor: 500 } });
    expect(screen.getByText(en.refundPage.shippingNone)).toBeInTheDocument();
    expect(screen.queryByLabelText(en.refundPage.shippingAmount)).toBeNull();
  });
});

describe("what the page refuses to show a form for", () => {
  const form = () => screen.queryByLabelText(en.refundPage.amount);

  it("a viewer", async () => {
    mocks.role = "viewer";
    await show();
    expect(screen.getByText(en.refundPage.locked)).toBeInTheDocument();
    expect(form()).toBeNull();
    expect(mocks.fetchRefundContext).not.toHaveBeenCalled();
  });

  it.each([
    ["outdated", en.refundPage.outdated],
    ["unauthorized", en.orderDetail.unauthorized],
    ["error", en.refundPage.unavailable],
  ])("%s, and a failed read says to check a refund just tried", async (outcome, message) => {
    mocks.fetchRefundContext.mockResolvedValue({ outcome });
    render(await page());
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByText(en.returnScreen.refundUnread) !== null).toBe(outcome === "error");
    expect(form()).toBeNull();
  });

  it.each([
    ["not_found", en.orderDetail.notFound],
    ["unauthorized", en.orderDetail.unauthorized],
    ["error", en.orderDetail.error],
  ])("an order that is %s", async (outcome, message) => {
    mocks.fetchOrder.mockResolvedValue({ outcome });
    render(await page());
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(mocks.fetchRefundContext).not.toHaveBeenCalled();
  });

  it("no payment, nothing left, and a refund that is not confirmed", async () => {
    const { again } = await show({ provider: null, canRefund: false, refundableMinor: 0 });
    expect(screen.getByText(en.refundPage.noPayment)).toBeInTheDocument();
    await again({ canRefund: false, refundableMinor: 0 });
    expect(screen.getByText(en.refundPage.nothingLeft)).toBeInTheDocument();
    await again({ canRefund: false, refundableMinor: 0, unconfirmedRefund: UNCONFIRMED });
    expect(screen.getByText(/isn't confirmed yet/)).toHaveTextContent("10.50");
    expect(form()).toBeNull();
  });
});

const UNCONFIRMED = {
  refundId: "0c000000-0000-4000-8000-00000000000c",
  amountMinor: 1050,
  currency: "EGP",
  sentAt: "2026-12-24T08:00:00.000Z",
  provider: "paymob",
  canSettle: false,
};

describe("the amount", () => {
  it("follows what is chosen until it is typed, and can go back to it", async () => {
    await show();
    type(quantity("unfulfilled"), "1");
    expect(amount()).toHaveValue("10.00");
    type(shipping(), "5");
    expect(amount()).toHaveValue("15.00");
    type(amount(), "12");
    type(quantity("fulfilled"), "1");
    expect(amount()).toHaveValue("12");
    fireEvent.click(screen.getByRole("button", { name: /^Use .*25\.00/ }));
    expect(amount()).toHaveValue("25.00");
    expect(submit()).toHaveAccessibleName(/25\.00/);
  });
});

describe("a refund", () => {
  it("asks first, with Cancel focused and all of it said, then sends exactly that", async () => {
    await show();
    type(quantity("unfulfilled"), "2");
    type(shipping(), "5");
    type(screen.getByLabelText(en.refundPage.reason), "torn box");
    fireEvent.click(notify());
    const dialog = await ask();
    expect(screen.getByRole("dialog")).toHaveAccessibleName(/Refund .*25\.00\?/);
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(/can't undo/);
    const cancel = dialog.getByRole("button", { name: en.refundPage.cancel });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(dialog.getByText(/Toy · Red × 2/)).toBeInTheDocument();
    expect(dialog.getByText(/^Shipping: .*5\.00/)).toBeInTheDocument();
    expect(dialog.getByText(en.refundPage.confirmSilent)).toBeInTheDocument();
    expect(mocks.refundUnitsAction).not.toHaveBeenCalled();

    let saved: string | undefined;
    mocks.refundUnitsAction.mockImplementationOnce(async () => {
      saved = onlyRecord(storage).key;
      return SUCCESS;
    });
    const press = dialog.getByRole("button", { name: en.refundPage.confirm });
    act(() => {
      press.click();
      press.click();
    });
    await settled();
    expect(mocks.refundUnitsAction).toHaveBeenCalledTimes(1);
    expect(posted()).toEqual({
      orderId: REFUND_ORDER_ID,
      attemptId: saved,
      amountMinor: "2500",
      shippingMinor: "500",
      currency: "EGP",
      lines: JSON.stringify([{ orderItemId: REFUND_LINE_ID, from: "unfulfilled", quantity: 2 }]),
      reason: "torn box",
      notifyCustomer: "false",
      pageTenantId: "tenant-1",
      pagePrincipalId: "staff-1",
    });
  });

  it("paid: says so, offers no second one, and goes back to the order", async () => {
    const { again } = await show();
    type(amount(), "10");
    await confirm(SUCCESS);
    await settled();
    expect(await screen.findByRole("status")).toHaveTextContent(/10\.00 was refunded/);
    expect(mocks.push.mock.calls).toEqual([[`/orders/${REFUND_ORDER_ID}`]]);
    // at once, while the last read still says there is money left
    expect(screen.queryByLabelText(en.refundPage.amount)).toBeNull();
    // the page is read again before it is left: neither a form nor "nothing left" replaces the result
    await again({ canRefund: false, refundableMinor: 0 });
    expect(screen.getByRole("status")).toHaveTextContent(/10\.00 was refunded/);
    expect(screen.queryByText(en.refundPage.nothingLeft)).toBeNull();
    expect(screen.queryByLabelText(en.refundPage.amount)).toBeNull();
    expect(mocks.push).toHaveBeenCalledTimes(1);
    expect(storage.data.size).toBe(0);
  });

  it.each([
    ["cod", en.orderPage.confirmRefundCash],
    ["manual", en.orderPage.confirmRefundManual],
  ])("%s: says the money is returned by hand", async (provider, said) => {
    await show({ provider });
    type(amount(), "1");
    await ask();
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(said);
  });

  it("Escape sends nothing and gives the focus back", async () => {
    await show();
    type(amount(), "1");
    await ask();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await settled();
    await waitFor(() => expect(submit()).toHaveFocus());
    expect(mocks.refundUnitsAction).not.toHaveBeenCalled();
    expect(amount()).toHaveValue("1");
  });
});

describe("units the customer sends back (wave 3b-2b-2)", () => {
  const CAIRO = {
    itemId: "0f000000-0000-4000-8000-00000000000f",
    warehouseName: "Cairo",
    remaining: 4,
  };
  const GIZA = { ...CAIRO, itemId: "0f000000-0000-4000-8000-00000000001f", warehouseName: "Giza" };
  const lines = (state: "ready" | "choose" | "pending" | "untracked" | "review") => [
    refundLine({
      ordered: 5,
      netMinor: 5000,
      fulfilled: 3,
      restock: {
        state,
        candidates: state === "ready" ? [CAIRO] : state === "choose" ? [CAIRO, GIZA] : [],
      },
    }),
  ];
  const box = (t: Dictionary = en) => screen.queryByLabelText(t.refundPage.restock);
  const sentLines = (call = 0) => JSON.parse(String(posted(call)["lines"])) as unknown;

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)(
    "the box comes with the units, is on, and says what it does: %s",
    async (locale, t) => {
      mocks.locale = locale;
      await show({ lines: lines("ready") });
      expect(box(t)).toBeNull();
      type(quantity("unfulfilled", t), "1");
      expect(box(t)).toBeNull();
      type(quantity("fulfilled", t), "2");
      expect(box(t)).toBeChecked();
      expect(box(t)).toHaveAccessibleDescription(t.refundPage.restockHint);
      fireEvent.click(
        screen.getByRole("button", { name: new RegExp(`^${t.refundPage.submitEmpty}`) }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(/Cairo/);
      expect(dialog.textContent).not.toMatch(/\{\w+\}/);
    },
  );

  it("on: confirms how many go where, and sends the place", async () => {
    await show({ lines: lines("ready") });
    type(quantity("fulfilled"), "2");
    const dialog = await confirm(SUCCESS);
    expect(dialog.getByText(/^2 back in stock at .*Cairo/)).toBeInTheDocument();
    await settled();
    expect(sentLines()).toEqual([
      {
        orderItemId: REFUND_LINE_ID,
        from: "fulfilled",
        quantity: 2,
        restockItemId: CAIRO.itemId,
      },
    ]);
  });

  it("off: says the stock stays as it is, and sends no place", async () => {
    await show({ lines: lines("ready") });
    type(quantity("fulfilled"), "2");
    fireEvent.click(box()!);
    const dialog = await confirm(SUCCESS);
    expect(dialog.getByText(en.refundPage.confirmNoRestock)).toBeInTheDocument();
    await settled();
    expect(sentLines()).toEqual([{ orderItemId: REFUND_LINE_ID, from: "fulfilled", quantity: 2 }]);
  });

  it("two places: asks which, and does not refund before it is chosen", async () => {
    await show({ lines: lines("choose") });
    type(quantity("fulfilled"), "1");
    const place = screen.getByLabelText(fill(en.refundPage.restockPlaceOf, { item: "Toy · Red" }));
    expect(place).toHaveValue("");
    fireEvent.click(submit());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(place).toHaveAttribute("aria-invalid", "true");
    expect(place).toHaveFocus();
    expect(place).toHaveAccessibleDescription(en.returnAccept.errorLocation);
    type(place, GIZA.itemId);
    const dialog = await confirm(SUCCESS);
    expect(dialog.getByText(/^1 back in stock at .*Giza/)).toBeInTheDocument();
    await settled();
    expect(sentLines()).toMatchObject([{ restockItemId: GIZA.itemId }]);
  });

  it.each([
    ["untracked", en.refundPage.restockUntracked],
    ["review", en.refundPage.restockReview],
    ["pending", en.refundPage.restockPending],
  ] as const)("%s: no box, says why, and the refund still works", async (state, said) => {
    await show({ lines: lines(state) });
    expect(screen.getByText(said)).toBeInTheDocument();
    type(quantity("fulfilled"), "1");
    expect(box()).toBeNull();
    await confirm(SUCCESS);
    await settled();
    expect(sentLines()).toEqual([{ orderItemId: REFUND_LINE_ID, from: "fulfilled", quantity: 1 }]);
  });

  it("the stock became known after a lost answer: pressing again is still the same refund", async () => {
    const { again } = await show({ lines: lines("pending") });
    type(quantity("fulfilled"), "1");
    const dialog = await confirm(new Error("connection lost"));
    await dialog.findByRole("alert");
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    await again({ lines: lines("ready") });
    expect(box()).toBeChecked();
    const second = await confirm(refundConflict("REFUND_ATTEMPT_MISMATCH", en));
    expect(await second.findByText(en.refundPage.attemptMismatch)).toBeInTheDocument();
    expect(sentLines(1)).toMatchObject([{ restockItemId: CAIRO.itemId }]);
    expect(posted(1)["attemptId"]).toBe(posted(0)["attemptId"]);
  });

  it("the place is gone when it is sent: says so, keeps what was typed, and can go on without it", async () => {
    const { again } = await show({ lines: lines("ready") });
    type(quantity("fulfilled"), "1");
    const dialog = await confirm(refundConflict("REFUND_RESTOCK_UNAVAILABLE", en));
    expect(await dialog.findByRole("alert")).toHaveTextContent(en.refundPage.restockUnavailable);
    await again({ lines: lines("review") });
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    expect(quantity("fulfilled")).toHaveValue("1");
    await confirm(SUCCESS);
    await settled();
    expect(sentLines(1)).toEqual([{ orderItemId: REFUND_LINE_ID, from: "fulfilled", quantity: 1 }]);
  });

  it("all of them are on a return: does not say what stock does, as nothing can be chosen", async () => {
    await show({ lines: [refundLine({ fulfilled: 0, onReturn: 1 })] });
    expect(screen.getByText(en.refundPage.fulfilledHintRestock)).toBeInTheDocument();
    expect(screen.queryByText(en.refundPage.fulfilledHint)).toBeNull();
  });

  it("an older server says nothing about stock: the page keeps its earlier words", async () => {
    await show();
    expect(screen.getByText(en.refundPage.fulfilledHint)).toBeInTheDocument();
    type(quantity("fulfilled"), "1");
    expect(box()).toBeNull();
  });
});

describe("a mistake is said at its field, and nothing is asked", () => {
  it.each([
    [
      "too many",
      () => type(quantity("unfulfilled"), "3"),
      () => quantity("unfulfilled"),
      "up to 2",
    ],
    ["half a unit", () => type(quantity("fulfilled"), "0.5"), () => quantity("fulfilled"), "whole"],
    ["too much shipping", () => type(shipping(), "6"), () => shipping(), "5.00"],
    ["too much money", () => type(amount(), "36"), () => amount(), "35.00"],
    ["not money", () => type(amount(), "10,50"), () => amount(), "EGP"],
    ["nothing at all", () => undefined, () => amount(), en.refundPage.errorAmountEmpty],
  ])("%s", async (_name, arrange, field, said) => {
    await show();
    arrange();
    expect(field()).not.toHaveAttribute("aria-invalid", "true");
    fireEvent.click(submit());
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(field()).toHaveFocus();
    expect(field()).toHaveAccessibleDescription(expect.stringContaining(said) as unknown as string);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(mocks.refundUnitsAction).not.toHaveBeenCalled();
  });
});

describe("an answer that is not a paid refund", () => {
  it("lost: kept on the page, and the same press repeats the same refund", async () => {
    const { again } = await show();
    type(quantity("unfulfilled"), "1");
    const dialog = await confirm(new Error("connection lost"));
    expect(await dialog.findByRole("alert")).toHaveTextContent(en.refundState.lost);
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    expect(screen.getByRole("alert")).toHaveTextContent(en.refundState.lost);

    // it had been paid: the balance moved, and it must still be the same attempt
    await again({ refundableMinor: 2500, lines: [refundLine({ refunded: 1, unfulfilled: 1 })] });
    expect(quantity("unfulfilled")).toHaveValue("1");
    await confirm(SUCCESS);
    await settled();
    expect(posted(1)["attemptId"]).toBe(posted(0)["attemptId"]);
    expect(await screen.findByRole("status")).toHaveTextContent("It was paid once");
  });

  it("found unpaid meanwhile: says that, not that the provider refused, and the next press is a new one", async () => {
    await show();
    type(amount(), "1");
    const dialog = await confirm(new Error("connection lost"));
    await dialog.findByRole("alert");
    // an admin settled it as not paid; the API then refuses this attempt for good
    mocks.refundUnitsAction.mockResolvedValueOnce(refundConflict("REFUND_REFUSED", en));
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.confirm }));
    expect(await dialog.findByText(en.refundPage.earlierUnpaid)).toBeInTheDocument();
    expect(dialog.queryByText(en.refundState.refused)).toBeNull();
    mocks.refundUnitsAction.mockResolvedValueOnce(SUCCESS);
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.confirm }));
    await settled();
    expect(posted(1)["attemptId"]).toBe(posted(0)["attemptId"]);
    expect(posted(2)["attemptId"]).not.toBe(posted(0)["attemptId"]);
    expect(await screen.findByRole("status")).toHaveTextContent(/was refunded/);
  });

  it("other choices are another refund", async () => {
    await show();
    type(amount(), "1");
    const dialog = await confirm(refundUnknown("said"));
    await dialog.findByRole("alert");
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    type(amount(), "2");
    await confirm(SUCCESS);
    await settled();
    expect(posted(1)["attemptId"]).not.toBe(posted(0)["attemptId"]);
  });

  it("not confirmed: once the page is read again no form is left, and the focus is not lost", async () => {
    const { again } = await show();
    type(amount(), "10.50");
    const dialog = await confirm(refundUnknown(en.refundState.justSent));
    await dialog.findByRole("alert");
    await again({ canRefund: false, refundableMinor: 0, unconfirmedRefund: UNCONFIRMED });
    await settled();
    expect(screen.getByText(/isn't confirmed yet/)).toBeInTheDocument();
    expect(screen.queryByLabelText(en.refundPage.amount)).toBeNull();
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 })).toHaveFocus());
    expect(onlyRecord(storage).key).toBe(posted()["attemptId"]);
  });

  it("units were taken meanwhile: what was typed stays, marked against the new limit", async () => {
    const { again } = await show();
    type(quantity("unfulfilled"), "2");
    const dialog = await confirm(refundConflict("REFUND_QUANTITIES_CHANGED", en));
    expect(await dialog.findByRole("alert")).toHaveTextContent(en.refundPage.quantitiesChanged);
    await again({ lines: [refundLine({ refunded: 1, unfulfilled: 1 })] });
    expect(dialog.getByRole("button", { name: en.refundPage.confirm })).toBeDisabled();
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    expect(quantity("unfulfilled")).toHaveValue("2");
    expect(quantity("unfulfilled")).toHaveAccessibleDescription(/up to 1/);
    expect(storage.data.size).toBe(0);
  });

  it("a line that is gone can be taken out of the refund", async () => {
    const { again } = await show();
    type(quantity("unfulfilled"), "1");
    type(amount(), "5");
    await again({ lines: [] });
    fireEvent.click(submit());
    expect(screen.getByText(en.refundPage.errorGone)).toBeInTheDocument();
    const remove = screen.getByRole("button", { name: en.refundPage.clearGone });
    expect(remove).toHaveFocus();
    fireEvent.click(remove);
    expect(screen.queryByText(en.refundPage.errorGone)).toBeNull();
    expect(submit()).toHaveFocus();
    await ask();
  });

  it.each([
    ["REFUND_AMOUNT_TOO_HIGH", () => amount(), en.refundPage.amountTooHigh],
    ["REFUND_SHIPPING_TOO_HIGH", () => shipping(), en.refundPage.shippingTooHigh],
  ])("%s marks its field until something is typed", async (code, field, said) => {
    await show();
    type(shipping(), "5");
    const dialog = await confirm(refundConflict(code, en));
    await dialog.findByRole("alert");
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(field()).toHaveAccessibleDescription(expect.stringContaining(said) as unknown as string);
    type(field(), "1");
    expect(field()).not.toHaveAttribute("aria-invalid", "true");
  });

  it("closed while it is out: no second one starts, and its answer is still said", async () => {
    let answer: (value: RefundActionState) => void = () => undefined;
    mocks.refundUnitsAction.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await show();
    type(amount(), "1");
    const dialog = await ask();
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.confirm }));
    fireEvent.click(dialog.getByRole("button", { name: en.refundPage.cancel }));
    await settled();
    const busy = await screen.findByRole("button", { name: en.refundPage.submitting });
    fireEvent.click(busy);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(amount()).toBeDisabled();
    await waitFor(() => expect(storage.data.size).toBe(1));
    await act(async () => answer(refundConflict("REFUND_REFUSED", en)));
    expect(await screen.findByRole("alert")).toHaveTextContent(en.refundState.refused);
    expect(mocks.refundUnitsAction).toHaveBeenCalledTimes(1);
    expect(submit()).toBeEnabled();
  });
});
