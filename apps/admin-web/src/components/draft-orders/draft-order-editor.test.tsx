import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DraftOrderDto } from "@/lib/api/draft-orders";
import { formatCurrency } from "@/lib/format";
import { isolateName } from "@/lib/orders/order-timeline";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const actions = vi.hoisted(() => ({
  saveDraftOrderAction: vi.fn(),
  sendDraftInvoiceAction: vi.fn(),
  completeDraftOrderAction: vi.fn(),
  deleteDraftOrderAction: vi.fn(),
  draftShippingRatesAction: vi.fn(),
  searchDraftProductsAction: vi.fn(),
  draftProductVariantsAction: vi.fn(),
  searchDraftCustomersAction: vi.fn(),
}));
const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("@/app/draft-orders/actions", () => actions);
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { DraftOrderEditor } = await import("./draft-order-editor");

const { saveDraftOrderAction, sendDraftInvoiceAction, completeDraftOrderAction } = actions;
const p = en.draftOrders.editor.payment;

const DTO: DraftOrderDto = {
  id: "01920000-0000-7000-8000-00000000d003",
  draftNumber: "D3",
  status: "open",
  version: 2,
  currency: "EGP",
  createdAt: "2026-10-25T10:00:00.000Z",
  updatedAt: "2026-10-25T10:00:00.000Z",
  invoiceSentAt: null,
  completedAt: null,
  customer: null,
  email: "sara@example.com",
  phone: "01001234567",
  shippingAddress: {
    name: "Mona Ali",
    phone: "01001234567",
    line1: "5 Nile St",
    line2: null,
    city: "Cairo",
    province: "EG-C",
    postalCode: "",
    country: "EG",
  },
  billingAddress: null,
  lines: [
    {
      productId: "p-1",
      variantId: "v-1",
      sku: "TEE",
      title: "Tee",
      variantTitle: "M",
      quantity: 2,
      unitPriceMinor: 25000,
      lineTotalMinor: 50000,
      imageUrl: null,
    },
  ],
  discount: { valueType: "fixed", value: 5000, reason: "Loyal", amountMinor: 5000 },
  shipping: { kind: "rate", method: "standard", title: "Standard", amountMinor: 500 },
  note: "call first",
  tags: ["vip"],
  totals: {
    subtotalMinor: 50000,
    discountMinor: 5000,
    shippingMinor: 500,
    taxMinor: 0,
    taxIncluded: true,
    totalMinor: 45500,
  },
  order: null,
  links: [],
  missing: { invoice: [], complete: [] },
};

const note = () => screen.getByLabelText("Note");
const typeNote = (value: string) => fireEvent.change(note(), { target: { value } });
const openCollect = async () => {
  fireEvent.keyDown(screen.getByRole("button", { name: p.collectPayment }), { key: "Enter" });
  return screen.findByRole("menu");
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const fn of [...Object.values(actions), ...Object.values(router)]) fn.mockReset();
});

describe("DraftOrderEditor", () => {
  it("a new draft shows 'Create order', no save bar until something changes, and Save sends ids only", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    render(<DraftOrderEditor draft={null} canEdit canMarkPaid={false} t={en} locale="en" />);
    expect(screen.getByRole("heading", { name: "Create order" })).toBeInTheDocument();
    expect(screen.queryByText("Unsaved changes")).toBeNull();
    typeNote("call first");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith(`/draft-orders/${DTO.id}`));
    const [id, version, input] = saveDraftOrderAction.mock.calls[0] ?? [];
    expect([id, version]).toEqual([null, null]);
    expect(input).toMatchObject({ note: "call first", lines: [] });
    expect(JSON.stringify(input)).not.toMatch(/unitPrice|lineTotal/);
  });

  it("Discard returns to the saved draft", () => {
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("call first!");
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(note()).toHaveValue("call first");
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("shows the field errors and the message when a save is refused", async () => {
    saveDraftOrderAction.mockResolvedValue({
      ok: false,
      message: en.draftOrders.editor.errors.invalid,
      code: null,
      fields: { "lines.0": "this product can no longer be sold" },
      conflict: false,
    });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("x");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("this product can no longer be sold")).toBeInTheDocument();
    expect(screen.getByText(en.draftOrders.editor.errors.invalid)).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("a version conflict offers Reload, which takes the other person's draft", async () => {
    saveDraftOrderAction.mockResolvedValue({
      ok: false,
      message: en.draftOrders.editor.errors.conflict,
      code: "VERSION_CONFLICT",
      fields: {},
      conflict: true,
    });
    const view = render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("mine");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const reloadButton = await screen.findByRole("button", { name: "Reload" });
    await waitFor(() => expect(reloadButton).toBeEnabled());
    fireEvent.click(reloadButton);
    expect(router.refresh).toHaveBeenCalled();
    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, version: 3, note: "theirs" }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    await waitFor(() => expect(note()).toHaveValue("theirs"));
    expect(screen.queryByText("Unsaved changes")).toBeNull();
  });

  it("a newer draft from the server never overwrites unsaved edits on its own", () => {
    const view = render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("mine");
    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, version: 3, note: "theirs" }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    expect(note()).toHaveValue("mine");
  });

  it("Mark as paid is disabled for non-admins, with the reason (spec §4.9, Ruling 25)", async () => {
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid={false} t={en} locale="en" />);
    await openCollect();
    const item = screen.getByRole("menuitem", { name: /Mark as paid/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Only admins can mark an order as paid")).toBeInTheDocument();
    fireEvent.click(item);
    expect(completeDraftOrderAction).not.toHaveBeenCalled();
  });

  it("a viewer sees the draft read-only (no Save, no Send invoice)", () => {
    render(<DraftOrderEditor draft={DTO} canEdit={false} canMarkPaid={false} t={en} locale="en" />);
    expect(screen.queryByRole("button", { name: "Send invoice" })).toBeNull();
    expect(screen.queryByRole("button", { name: p.collectPayment })).toBeNull();
    expect(note()).toHaveAttribute("readonly");
  });

  it("a completed draft is read-only with a banner linking its order", () => {
    render(
      <DraftOrderEditor
        draft={{ ...DTO, status: "completed", order: { id: "o-1", orderNumber: "1001" } }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    expect(screen.getByText("This draft order was completed.")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: `View order ${isolateName("#1001")}` }),
    ).toHaveAttribute("href", "/orders/o-1");
    expect(screen.queryByRole("button", { name: p.collectPayment })).toBeNull();
  });

  it("Send invoice saves first when there are unsaved changes (Pre-flight 10)", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    sendDraftInvoiceAction.mockResolvedValue({ ok: true, url: "https://s/c/x", shopName: "Shop" });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("call first!");
    fireEvent.click(screen.getByRole("button", { name: "Send invoice" }));
    expect(await screen.findByDisplayValue("https://s/c/x")).toBeInTheDocument();
    expect(saveDraftOrderAction.mock.invocationCallOrder[0]).toBeLessThan(
      sendDraftInvoiceAction.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("Send invoice without changes issues the link without saving", async () => {
    sendDraftInvoiceAction.mockResolvedValue({ ok: true, url: "https://s/c/x", shopName: "Shop" });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: "Send invoice" }));
    expect(await screen.findByDisplayValue("https://s/c/x")).toBeInTheDocument();
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
    expect(sendDraftInvoiceAction).toHaveBeenCalledWith(DTO.id);
  });

  it("Send invoice is single-flight: a second press while a link is made mints nothing", async () => {
    let finish: (value: unknown) => void = () => undefined;
    sendDraftInvoiceAction.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const button = screen.getByRole("button", { name: "Send invoice" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    await act(async () => finish({ ok: true, url: "https://s/c/x", shopName: "Shop" }));
    expect(sendDraftInvoiceAction).toHaveBeenCalledTimes(1);
  });

  it("Mark as paid on a dirty form confirms the total the save produced (Pre-flight 11)", async () => {
    const after = { ...DTO, version: 3, totals: { ...DTO.totals, totalMinor: 99900 } };
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: after });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("two more");
    await openCollect();
    fireEvent.click(screen.getByRole("menuitem", { name: p.markAsPaid }));
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm).toHaveBeenCalledWith(
      p.confirmMarkAsPaid.replace("{total}", formatCurrency("en", 99900, "EGP")),
    );
    expect(saveDraftOrderAction.mock.invocationCallOrder[0]).toBeLessThan(
      confirm.mock.invocationCallOrder[0] ?? 0,
    );
    expect(completeDraftOrderAction).not.toHaveBeenCalled();
  });

  it("Collect on delivery creates the order and opens it", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    completeDraftOrderAction.mockResolvedValue({ ok: true, orderId: "o-1" });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid={false} t={en} locale="en" />);
    await openCollect();
    fireEvent.click(screen.getByRole("menuitem", { name: p.collectOnDelivery }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/orders/o-1"));
    expect(completeDraftOrderAction).toHaveBeenCalledWith(DTO.id, "collect_on_delivery");
  });

  it("after PAYMENT_NOT_RECORDED, Try again repeats the same payment without asking again", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    completeDraftOrderAction.mockResolvedValueOnce({
      ok: false,
      message: "Order #1001 was created but the payment was not recorded — try again.",
      code: "PAYMENT_NOT_RECORDED",
    });
    completeDraftOrderAction.mockResolvedValueOnce({ ok: true, orderId: "o-1" });
    const view = render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    await openCollect();
    fireEvent.click(screen.getByRole("menuitem", { name: p.markAsPaid }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Order #1001 was created");
    // The draft now reads completed (the order exists): the retry is still offered.
    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, status: "completed", order: { id: "o-1", orderNumber: "1001" } }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    // The rerender hands the editor a newer draft, which it adopts in an effect while the failed
    // action's transition is still settling — so wait for the banner rather than reading it at once.
    expect(await screen.findByText("This draft order was completed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/orders/o-1"));
    expect(completeDraftOrderAction.mock.calls).toEqual([
      [DTO.id, "paid"],
      [DTO.id, "paid"],
    ]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("after DRAFT_BUSY the draft is reloaded, and the next confirmation shows its new total", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    completeDraftOrderAction.mockResolvedValue({
      ok: false,
      message: en.draftOrders.editor.errors.busy,
      code: "DRAFT_BUSY",
    });
    const view = render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    await openCollect();
    fireEvent.click(screen.getByRole("menuitem", { name: p.collectOnDelivery }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalled());
    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, version: 4, totals: { ...DTO.totals, totalMinor: 70000 } }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    confirm.mockReturnValue(false);
    await openCollect();
    fireEvent.click(screen.getByRole("menuitem", { name: p.collectOnDelivery }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    expect(confirm).toHaveBeenLastCalledWith(
      p.confirmCollect.replace("{total}", formatCurrency("en", 70000, "EGP")),
    );
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
  });

  it("a completed draft offers to record its payment again, without saving, for staff who edit (I-1)", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    completeDraftOrderAction.mockResolvedValue({ ok: true, orderId: "o-1" });
    const completed = {
      ...DTO,
      status: "completed" as const,
      order: { id: "o-1", orderNumber: "1001" },
    };
    render(<DraftOrderEditor draft={completed} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.keyDown(
      screen.getByRole("button", { name: en.draftOrders.editor.recordPaymentAgain }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: p.markAsPaid }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/orders/o-1"));
    expect(confirm).toHaveBeenCalledWith(
      en.draftOrders.editor.confirmRecordAgain.replace(
        "{total}",
        formatCurrency("en", 45500, "EGP"),
      ),
    );
    expect(completeDraftOrderAction).toHaveBeenCalledWith(DTO.id, "paid");
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
  });

  it("recording again keeps Mark as paid admin-only, and is hidden from viewers", async () => {
    const completed = {
      ...DTO,
      status: "completed" as const,
      order: { id: "o-1", orderNumber: "1001" },
    };
    const view = render(
      <DraftOrderEditor draft={completed} canEdit canMarkPaid={false} t={en} locale="en" />,
    );
    fireEvent.keyDown(
      screen.getByRole("button", { name: en.draftOrders.editor.recordPaymentAgain }),
      { key: "Enter" },
    );
    expect(await screen.findByRole("menuitem", { name: p.markAsPaid })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: p.collectOnDelivery })).toBeInTheDocument();
    view.unmount();
    render(
      <DraftOrderEditor draft={completed} canEdit={false} canMarkPaid={false} t={en} locale="en" />,
    );
    expect(
      screen.queryByRole("button", { name: en.draftOrders.editor.recordPaymentAgain }),
    ).toBeNull();
    expect(screen.getByRole("link", { name: /View order/ })).toHaveAttribute("href", "/orders/o-1");
  });

  it("Delete confirms, then goes back to the Drafts list", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    actions.deleteDraftOrderAction.mockResolvedValue({ ok: true });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.keyDown(screen.getByRole("button", { name: en.draftOrders.editor.moreActions }), {
      key: "Enter",
    });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: en.draftOrders.editor.deleteDraft }),
    );
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/draft-orders"));
    expect(actions.deleteDraftOrderAction).toHaveBeenCalledWith(DTO.id);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the delete question keeps #D3 in one piece in a right-to-left sentence (M-6)", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.keyDown(screen.getByRole("button", { name: en.draftOrders.editor.moreActions }), {
      key: "Enter",
    });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: en.draftOrders.editor.deleteDraft }),
    );
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(confirm.mock.calls[0]?.[0]).toContain(isolateName("#D3"));
    expect(actions.deleteDraftOrderAction).not.toHaveBeenCalled();
  });

  it("a saved draft's #D3 heading is isolated left-to-right inside an Arabic page", () => {
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={ar} locale="ar" />);
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).not.toHaveAttribute("dir");
    const isolate = heading.querySelector("bdi");
    expect(isolate).not.toBeNull();
    expect(isolate).toHaveAttribute("dir", "ltr");
    expect(isolate).toHaveTextContent("#D3");
    expect(heading.textContent).toBe("#D3");
  });

  it("the title isolates only #D3, so an Arabic page keeps its own direction (M-6)", () => {
    render(<DraftOrderEditor draft={null} canEdit canMarkPaid t={en} locale="en" />);
    expect(screen.getByRole("heading", { name: "Create order" })).not.toHaveAttribute("dir");
  });

  it("opening Shipping on an untouched new draft creates no draft, and says what is missing (M-9)", async () => {
    render(<DraftOrderEditor draft={null} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: p.addShipping }));
    expect(
      await screen.findByText(en.draftOrders.editor.shippingDialog.needsAddress),
    ).toBeInTheDocument();
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
  });

  it("on /new, a draft created by Shipping is then updated, and Reload opens its own page (M-2)", async () => {
    actions.searchDraftProductsAction.mockResolvedValue([
      {
        id: "p-1",
        title: "Tee",
        imageUrl: null,
        variantCount: 1,
        priceMinor: 25000,
        currency: "EGP",
      },
    ]);
    actions.draftProductVariantsAction.mockResolvedValue([
      {
        productId: "p-1",
        variantId: "v-1",
        title: "Tee",
        variantTitle: null,
        sku: "TEE",
        priceMinor: 25000,
        currency: "EGP",
        imageUrl: null,
      },
    ]);
    actions.draftShippingRatesAction.mockResolvedValue({ ok: true, rates: [] });
    saveDraftOrderAction.mockResolvedValueOnce({ ok: true, draft: DTO });
    saveDraftOrderAction.mockResolvedValueOnce({
      ok: false,
      message: en.draftOrders.editor.errors.conflict,
      code: "VERSION_CONFLICT",
      fields: {},
      conflict: true,
    });
    const c = en.draftOrders.editor.customer;
    render(<DraftOrderEditor draft={null} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.draftOrders.editor.products.browse }));
    fireEvent.click(await screen.findByRole("button", { name: /Tee/ }));
    await screen.findByLabelText("Quantity of Tee");
    fireEvent.click(screen.getByRole("button", { name: c.addAddress }));
    fireEvent.change(screen.getByLabelText(c.address.line1), { target: { value: "5 Nile St" } });
    fireEvent.change(screen.getByLabelText(c.address.city), { target: { value: "Cairo" } });
    fireEvent.click(screen.getByRole("button", { name: p.addShipping }));
    await waitFor(() => expect(actions.draftShippingRatesAction).toHaveBeenCalledWith(DTO.id));
    expect(saveDraftOrderAction.mock.calls[0]?.slice(0, 2)).toEqual([null, null]);
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: en.draftOrders.editor.shippingDialog.cancel }),
    );
    typeNote("later");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(saveDraftOrderAction.mock.calls[1]?.slice(0, 2)).toEqual([DTO.id, DTO.version]);
    await waitFor(() => expect(reload).toBeEnabled());
    fireEvent.click(reload);
    expect(router.replace).toHaveBeenCalledWith(`/draft-orders/${DTO.id}`);
    expect(router.refresh).not.toHaveBeenCalled();
  });

  it("an older draft from the server never replaces a newer saved one (M-3)", () => {
    const view = render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, version: 1, note: "older", updatedAt: "2026-10-24T10:00:00.000Z" }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );
    expect(note()).toHaveValue("call first");
  });

  it("a quantity typed with a comma is refused at its box, and nothing is saved", async () => {
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const box = () => screen.getByLabelText("Quantity of Tee");
    typeNote("a");

    // Typed key by key, "3,5" passes through "3": that must not be saved either.
    fireEvent.change(box(), { target: { value: "3" } });
    fireEvent.change(box(), { target: { value: "3,5" } });
    fireEvent.blur(box());

    expect(box()).toHaveValue("3,5");
    expect(box()).toHaveAttribute("aria-invalid", "true");
    expect(box()).toHaveAccessibleDescription(en.formErrors.wholeNumber);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
  });

  it("a quantity with its thousands comma fits the box and saves whole", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const box = () => screen.getByLabelText("Quantity of Tee");

    // No `maxLength`: the browser would cut a long paste to a shorter quantity that reads fine.
    expect(box()).not.toHaveAttribute("maxlength");
    fireEvent.change(box(), { target: { value: "1,250" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(saveDraftOrderAction.mock.calls[0]?.[2]).toMatchObject({ lines: [{ quantity: 1250 }] });
  });

  it.each(["3.5", "3٫5", "3،5", "0", "abc", "1,000.5", "12345"])(
    "a quantity of %j is refused at its box, kept on blur, and nothing is saved",
    async (typed) => {
      render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
      const box = () => screen.getByLabelText("Quantity of Tee");
      typeNote("a");

      fireEvent.change(box(), { target: { value: "3" } });
      fireEvent.change(box(), { target: { value: typed } });
      fireEvent.blur(box());

      expect(box()).toHaveValue(typed);
      expect(box()).toHaveAttribute("aria-invalid", "true");
      expect(box()).toHaveAccessibleDescription(en.formErrors.wholeNumber);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });
      expect(saveDraftOrderAction).not.toHaveBeenCalled();
    },
  );

  it("after a refused 3.5, the corrected 4 is what is sent", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const box = () => screen.getByLabelText("Quantity of Tee");
    fireEvent.change(box(), { target: { value: "3" } });
    fireEvent.change(box(), { target: { value: "3.5" } });
    fireEvent.blur(box());
    fireEvent.change(box(), { target: { value: "4" } });
    fireEvent.blur(box());

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
    expect(saveDraftOrderAction.mock.calls[0]?.[2]).toMatchObject({ lines: [{ quantity: 4 }] });
  });

  /** The draft's own line: a second variant added later has a box of the same name. */
  const quantityBox = () => screen.getAllByLabelText("Quantity of Tee")[0]!;
  const button = (name: string) => screen.getByRole("button", { name });
  const typeQuantity = (value: string) => fireEvent.change(quantityBox(), { target: { value } });
  const enter = () => act(() => quantityBox().focus());
  /** Focus moves as a browser moves it, so the box is left before anything else happens. */
  const focusOn = (element: HTMLElement) => act(() => element.focus());
  /** A mouse press or a tap: down, the focus moves, up, click. */
  const press = async (element: HTMLElement) => {
    if (fireEvent.mouseDown(element)) focusOn(element);
    fireEvent.mouseUp(element);
    await act(async () => {
      fireEvent.click(element);
    });
  };
  /** "35" erased with Backspace: the "3" passed on the way is what the form still holds. */
  const erase35 = () => {
    enter();
    typeQuantity("35");
    typeQuantity("3");
    typeQuantity("");
  };
  const expectRefusedEmpty = () => {
    expect(quantityBox()).toHaveValue("");
    expect(quantityBox()).toHaveAttribute("aria-invalid", "true");
    expect(quantityBox()).toHaveAccessibleDescription(en.formErrors.wholeNumber);
  };
  const expectNothingSent = () => {
    expect(saveDraftOrderAction).not.toHaveBeenCalled();
    expect(sendDraftInvoiceAction).not.toHaveBeenCalled();
    expect(completeDraftOrderAction).not.toHaveBeenCalled();
    expect(actions.draftShippingRatesAction).not.toHaveBeenCalled();
    expect(screen.getByText(en.draftOrders.editor.errors.invalid)).toBeInTheDocument();
  };
  const renderDraft = (draft: DraftOrderDto = DTO) =>
    render(<DraftOrderEditor draft={draft} canEdit canMarkPaid t={en} locale="en" />);

  it("an emptied box says nothing while the person is in it, and already holds Save", async () => {
    renderDraft();
    erase35();

    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
    expect(quantityBox()).not.toHaveAttribute("aria-invalid");
    await act(async () => {
      fireEvent.click(button("Save"));
    });
    expectNothingSent();
  });

  it("Tab to Save then Enter sends nothing: the box stays empty, with its message", async () => {
    renderDraft();
    erase35();

    focusOn(button("Save"));
    expectRefusedEmpty();
    // Enter on a focused button clicks it.
    fireEvent.keyDown(button("Save"), { key: "Enter" });
    await act(async () => {
      fireEvent.click(button("Save"));
    });

    expectNothingSent();
    expectRefusedEmpty();
  });

  it.each(["Save", "Send invoice"])(
    "a press on %s with an emptied box sends nothing",
    async (n) => {
      renderDraft();
      erase35();

      await press(button(n));

      expectNothingSent();
      expectRefusedEmpty();
    },
  );

  it("a press on Mark as paid with an emptied box sends and confirms nothing", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderDraft();
    erase35();

    await press(button(p.collectPayment));
    expectRefusedEmpty();
    // jsdom has no pointer events, which is what opens the menu under a mouse.
    await openCollect();
    await press(screen.getByRole("menuitem", { name: p.markAsPaid }));

    expectNothingSent();
    expect(confirm).not.toHaveBeenCalled();
    expect(quantityBox()).toHaveValue("");
  });

  it("a press on Add shipping with an emptied box saves nothing and asks for no rates", async () => {
    renderDraft({ ...DTO, shipping: null });
    erase35();

    await press(button(p.addShipping));

    expectNothingSent();
    // The dialog hides the page behind it from assistive queries; the box itself is what is checked.
    expect(screen.getByLabelText("Quantity of Tee")).toHaveValue("");
    expect(screen.getByText(en.formErrors.wholeNumber)).toBeInTheDocument();
  });

  it("leaving an emptied box for the page keeps it empty, and coming back keeps the message", () => {
    renderDraft();
    erase35();
    act(() => quantityBox().blur());
    expectRefusedEmpty();

    enter();
    expectRefusedEmpty();

    // Once a number has been typed, clearing again is quiet until the box is left again. It is the
    // number the line already holds, so nothing but the typing itself can have unmarked the box.
    typeQuantity("3");
    typeQuantity("");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
  });

  it("the number typed into an emptied box is what is sent", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    renderDraft();
    erase35();
    await press(button("Save"));

    enter();
    typeQuantity("4");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
    await press(button("Save"));

    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
    expect(saveDraftOrderAction.mock.calls[0]?.[2]).toMatchObject({ lines: [{ quantity: 4 }] });
  });

  it("removing the emptied line lets Save work", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    renderDraft();
    erase35();

    await press(button("Remove Tee"));
    await press(button("Save"));

    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
    expect(saveDraftOrderAction.mock.calls[0]?.[2]).toMatchObject({ lines: [] });
  });

  // The second case leaves the line's quantity where the saved draft has it.
  it.each([
    ["35 erased", ["35", "3", ""]],
    ["the saved 2 erased", [""]],
  ])("Discard brings back the saved number and no message (%s)", async (_name, keys) => {
    renderDraft();
    typeNote("call first!");
    enter();
    for (const key of keys) typeQuantity(key);

    await press(button("Discard"));

    expect(quantityBox()).toHaveValue("2");
    expect(quantityBox()).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
    // Cleared anew, it is quiet again until it is left.
    enter();
    typeQuantity("");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
  });

  it("a new quantity from the server replaces an emptied box and its message", () => {
    const view = renderDraft();
    enter();
    typeQuantity("");
    act(() => quantityBox().blur());
    expectRefusedEmpty();

    view.rerender(
      <DraftOrderEditor
        draft={{ ...DTO, version: 3, lines: [{ ...DTO.lines[0]!, quantity: 7 }] }}
        canEdit
        canMarkPaid
        t={en}
        locale="en"
      />,
    );

    expect(quantityBox()).toHaveValue("7");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
  });

  it.each([
    ["٢", "2"],
    ["02", "2"],
  ])("leaving a box holding %j shows %j", (typed, shown) => {
    renderDraft();
    enter();
    typeQuantity(typed);

    act(() => quantityBox().blur());

    expect(quantityBox()).toHaveValue(shown);
  });

  const variant = (productId: string, variantId: string, title: string, variantTitle: string) => ({
    productId,
    variantId,
    title,
    variantTitle,
    sku: variantId,
    priceMinor: 25000,
    currency: "EGP",
    imageUrl: null,
  });
  const TEE_M = variant("p-1", "v-1", "Tee", "M");
  const TEE_L = variant("p-1", "v-2", "Tee", "L");
  const MUG = variant("p-2", "v-9", "Mug", "Blue");
  const WITH_MUG: DraftOrderDto = {
    ...DTO,
    lines: [...DTO.lines, { ...DTO.lines[0]!, ...MUG, quantity: 1 }],
  };
  /** The catalogue the picker reads: each product and its variants. */
  const sells = (...variants: (typeof TEE_M)[]) => {
    actions.searchDraftProductsAction.mockResolvedValue(
      [...new Map(variants.map((v) => [v.productId, v])).values()].map((v) => ({
        id: v.productId,
        title: v.title,
        imageUrl: null,
        variantCount: variants.filter((o) => o.productId === v.productId).length,
        priceMinor: v.priceMinor,
        currency: v.currency,
      })),
    );
    actions.draftProductVariantsAction.mockImplementation((id: string) =>
      Promise.resolve(variants.filter((v) => v.productId === id)),
    );
  };
  const picker = () => screen.getByRole("dialog");
  const chooseProduct = async (title: string) => {
    await press(button(en.draftOrders.editor.products.browse));
    fireEvent.click(await within(picker()).findByRole("button", { name: new RegExp(`^${title}`) }));
  };
  /** Radix moves the focus a tick after its dialog has gone. */
  const pickerGone = async () => {
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  };
  const addOnlyVariant = async (title: string) => {
    await chooseProduct(title);
    await pickerGone();
  };
  const sentLines = () => saveDraftOrderAction.mock.calls.at(-1)?.[2];

  // The reviewer's sequence: "3" was only passed on the way, so "one more" of it means nothing.
  it.each([
    ["erased 35", ["35", "3", ""], ""],
    ["3.5", ["3", "3.5"], "3.5"],
  ])(
    "adding a held line's variant again leaves the line alone and goes to its box (%s)",
    async (_name, keys, shown) => {
      saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
      sells(TEE_M);
      renderDraft();
      enter();
      for (const key of keys) typeQuantity(key);

      await addOnlyVariant("Tee");

      expect(quantityBox()).toHaveValue(shown);
      expect(quantityBox()).toHaveAccessibleDescription(en.formErrors.wholeNumber);
      expect(quantityBox()).toHaveFocus();
      // Only the picker that was refused sends the focus there, not the next one.
      await press(button(en.draftOrders.editor.products.browse));
      fireEvent.keyDown(picker(), { key: "Escape" });
      await pickerGone();
      expect(quantityBox()).not.toHaveFocus();
      await press(button("Save"));
      expectNothingSent();

      enter();
      typeQuantity("4");
      await press(button("Save"));
      expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
      expect(sentLines()).toMatchObject({ lines: [{ variantId: "v-1", quantity: 4 }] });
    },
  );

  it.each([
    ["another product", [TEE_M, MUG], "Mug", "v-9"],
    ["another variant of the same product", [TEE_M, TEE_L], "Tee", "v-2"],
  ])(
    "adding %s is done, and the emptied line stays held",
    async (_name, catalogue, title, added) => {
      saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
      sells(...catalogue);
      renderDraft();
      erase35();

      await chooseProduct(title);
      if (catalogue.every((v) => v.productId === "p-1")) {
        const row = (await within(picker()).findByText("L")).closest("li")!;
        fireEvent.click(
          within(row).getByRole("button", { name: en.draftOrders.editor.picker.add }),
        );
      }
      await pickerGone();

      expectRefusedEmpty();
      expect(quantityBox()).not.toHaveFocus();
      await press(button("Save"));
      expectNothingSent();

      enter();
      typeQuantity("4");
      await press(button("Save"));
      expect(sentLines()).toMatchObject({
        lines: [
          { variantId: "v-1", quantity: 4 },
          { variantId: added, quantity: 1 },
        ],
      });
    },
  );

  it("a line that is not held still gets one more while another line is held", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: WITH_MUG });
    sells(MUG);
    renderDraft(WITH_MUG);
    erase35();

    await addOnlyVariant("Mug");

    expect(screen.getByLabelText("Quantity of Mug")).toHaveValue("2");
    expect(screen.getByLabelText("Quantity of Mug")).not.toHaveFocus();
    expectRefusedEmpty();
    await press(button("Save"));
    expectNothingSent();
  });

  it("a removed line comes back from the picker as one, with no hold", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    sells(TEE_M);
    renderDraft();
    erase35();
    await press(button("Remove Tee"));

    await addOnlyVariant("Tee");

    expect(quantityBox()).toHaveValue("1");
    await press(button("Save"));
    expect(sentLines()).toMatchObject({ lines: [{ variantId: "v-1", quantity: 1 }] });
  });

  it("closing the picker drops an answer still on its way", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    sells(MUG);
    let answer: (variants: unknown) => void = () => undefined;
    actions.draftProductVariantsAction.mockReturnValue(new Promise((done) => (answer = done)));
    renderDraft();
    erase35();
    await chooseProduct("Mug");
    fireEvent.keyDown(picker(), { key: "Escape" });
    await pickerGone();
    enter();
    typeQuantity("4");

    // Its lines are the ones from before the 4 was typed, with the "3" passed on the way.
    await act(async () => answer([MUG]));

    expect(quantityBox()).toHaveValue("4");
    await press(button("Save"));
    expect(sentLines()).toMatchObject({ lines: [{ variantId: "v-1", quantity: 4 }] });
  });

  /** A save that is still running, and the answer it gets when told. */
  const runningSave = () => {
    let answer: (result: unknown) => void = () => undefined;
    saveDraftOrderAction.mockReturnValueOnce(new Promise((done) => (answer = done)));
    return (draft: DraftOrderDto) => act(async () => answer({ ok: true, draft }));
  };

  it("the answer of a save running while the box is emptied leaves it emptied and held", async () => {
    const answer = runningSave();
    renderDraft();
    typeNote("a");
    await press(button("Save"));
    erase35();

    await answer({ ...DTO, version: 3, note: "a" });
    act(() => quantityBox().blur());

    expectRefusedEmpty();
    await press(button("Save"));
    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
    expect(screen.getByText(en.draftOrders.editor.errors.invalid)).toBeInTheDocument();
  });

  // Here the form reads what was submitted, so the server's answer replaces it.
  it("the same when the saved number is the one passed on the way", async () => {
    const answer = runningSave();
    renderDraft();
    typeQuantity("3");
    await press(button("Save"));
    enter();
    typeQuantity("");

    await answer({ ...DTO, version: 3, lines: [{ ...DTO.lines[0]!, quantity: 3 }] });
    act(() => quantityBox().blur());

    expectRefusedEmpty();
    await press(button("Send invoice"));
    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
    expect(sendDraftInvoiceAction).not.toHaveBeenCalled();
  });

  const serverDraft = (quantity: number) => ({
    ...DTO,
    version: 3,
    lines: [{ ...DTO.lines[0]!, quantity }],
  });
  const editorWith = (draft: DraftOrderDto) => (
    <DraftOrderEditor draft={draft} canEdit canMarkPaid t={en} locale="en" />
  );

  it("a server refresh that keeps the line's quantity keeps the box emptied and held", async () => {
    const view = renderDraft();
    enter();
    typeQuantity("");
    act(() => quantityBox().blur());

    view.rerender(editorWith({ ...serverDraft(2), note: "changed elsewhere" }));

    expect(note()).toHaveValue("changed elsewhere");
    expectRefusedEmpty();
    await press(button("Send invoice"));
    expectNothingSent();
  });

  it.each([
    [7, "7"],
    [3, ""],
  ])(
    "Reload with %i on the server shows that number, or stays held on the one passed (%j)",
    async (quantity, shown) => {
      saveDraftOrderAction.mockResolvedValue({
        ok: false,
        message: en.draftOrders.editor.errors.conflict,
        code: "VERSION_CONFLICT",
        fields: {},
        conflict: true,
      });
      const view = renderDraft();
      typeNote("a");
      await press(button("Save"));
      erase35();

      await press(button("Reload"));
      view.rerender(editorWith(serverDraft(quantity)));

      expect(quantityBox()).toHaveValue(shown);
      // Either way the form reads as saved now, so Send invoice is what would act on it.
      if (shown === "") await press(button("Send invoice"));
      expect(sendDraftInvoiceAction).not.toHaveBeenCalled();
      expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(en.formErrors.wholeNumber) === null).toBe(shown !== "");
    },
  );

  const CAP = variant("p-3", "v-3", "Cap", "One");
  const lineFor = (of: typeof TEE_M, quantity: number) => ({ ...DTO.lines[0]!, ...of, quantity });
  const V5: DraftOrderDto = { ...DTO, version: 5, lines: [lineFor(TEE_M, 2), lineFor(CAP, 1)] };
  const v6 = (...lines: DraftOrderDto["lines"]): DraftOrderDto => ({ ...V5, version: 6, lines });
  const sentLine = (of: typeof TEE_M, quantity: number) => ({
    productId: of.productId,
    variantId: of.variantId,
    quantity,
  });

  /** The product is pressed and its variants are still on their way; answers when told. */
  const pendingPick = async (of: typeof TEE_M) => {
    sells(of);
    let done: (variants: unknown) => void = () => undefined;
    actions.draftProductVariantsAction.mockReturnValue(new Promise((resolve) => (done = resolve)));
    await chooseProduct(of.title);
    return async () => {
      await act(async () => done([of]));
      await pickerGone();
    };
  };

  /** Opens `V5`, and lets `newer` land while a pick is on its way. */
  const pickAcross = async (source: string, pick: typeof TEE_M, newer: DraftOrderDto) => {
    const view = renderDraft(V5);
    const answerSave = source === "a server refresh" ? null : runningSave();
    if (answerSave !== null) {
      typeNote("a");
      await press(button("Save"));
    }
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: newer });
    const answerPick = await pendingPick(pick);
    if (answerSave === null) view.rerender(editorWith(newer));
    else await answerSave(newer);
    await answerPick();
  };

  const pickCases = [
    {
      what: "another product is added to the newer lines",
      pick: MUG,
      newer: v6(lineFor(TEE_M, 7), lineFor(CAP, 1)),
      lines: [sentLine(TEE_M, 7), sentLine(CAP, 1), sentLine(MUG, 1)],
    },
    {
      what: "a line's own product adds one to the newer number",
      pick: TEE_M,
      newer: v6(lineFor(TEE_M, 7), lineFor(CAP, 1)),
      lines: [sentLine(TEE_M, 8), sentLine(CAP, 1)],
    },
    {
      what: "a line the newer draft removed stays removed",
      pick: MUG,
      newer: v6(lineFor(TEE_M, 7)),
      lines: [sentLine(TEE_M, 7), sentLine(MUG, 1)],
    },
  ];
  describe.each(["a server refresh", "the answer of a running save"])(
    "a pick answering after %s",
    (source) => {
      it.each(pickCases)("$what", async ({ pick, newer, lines }) => {
        await pickAcross(source, pick, newer);
        const sentBefore = saveDraftOrderAction.mock.calls.length;

        await press(button("Save"));

        expect(saveDraftOrderAction).toHaveBeenCalledTimes(sentBefore + 1);
        const [id, version, input] = saveDraftOrderAction.mock.calls.at(-1)!;
        expect([id, version]).toEqual([DTO.id, 6]);
        expect(input.lines).toEqual(lines);
      });
    },
  );

  // "25" erased holds 2, the saved number, so the form reads untouched and a refresh lands.
  it("a hold the refresh released no longer stops the pick", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: V5 });
    const view = renderDraft(V5);
    enter();
    typeQuantity("25");
    typeQuantity("2");
    typeQuantity("");
    const answerPick = await pendingPick(TEE_M);

    view.rerender(editorWith(v6(lineFor(TEE_M, 7), lineFor(CAP, 1))));
    await answerPick();

    expect(quantityBox()).toHaveValue("8");
    await press(button("Save"));
    expect(sentLines()).toMatchObject({ lines: [sentLine(TEE_M, 8), sentLine(CAP, 1)] });
  });

  it("a hold the refresh kept still stops the pick, and the newer lines stand", async () => {
    const view = renderDraft(V5);
    enter();
    typeQuantity("");
    const answerPick = await pendingPick(TEE_M);

    view.rerender(editorWith(v6(lineFor(TEE_M, 2), lineFor(CAP, 3))));
    await answerPick();

    expectRefusedEmpty();
    expect(quantityBox()).toHaveFocus();
    expect(screen.getByLabelText("Quantity of Cap")).toHaveValue("3");
  });

  it("one more never passes 9999", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: V5 });
    sells(TEE_M);
    renderDraft({ ...DTO, lines: [lineFor(TEE_M, 9999)] });

    await addOnlyVariant("Tee");

    expect(quantityBox()).toHaveValue("9999");
  });

  // A browser renders between two events; batched, the second one's handler is from the render
  // before the first, which is what a writer must not build on.
  it.each([
    ["Cap", "Tee", TEE_M],
    ["Tee", "Cap", CAP],
  ])(
    "%s removed and %s typed before the next render: the line stays removed",
    async (removed, typed, kept) => {
      saveDraftOrderAction.mockResolvedValue({ ok: true, draft: V5 });
      renderDraft(V5);

      act(() => {
        fireEvent.click(button(`Remove ${removed}`));
        fireEvent.change(screen.getByLabelText(`Quantity of ${typed}`), {
          target: { value: "4" },
        });
      });
      await press(button("Save"));

      expect(sentLines()).toMatchObject({ lines: [sentLine(kept, 4)] });
    },
  );

  it("two lines removed before the next render are both removed", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: V5 });
    renderDraft(V5);

    act(() => {
      fireEvent.click(button("Remove Tee"));
      fireEvent.click(button("Remove Cap"));
    });
    await press(button("Save"));

    expect(sentLines()).toMatchObject({ lines: [] });
  });

  it.each(["2,5", "3.5"])("Discard clears a refused quantity (%s)", (typed) => {
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const box = () => screen.getByLabelText("Quantity of Tee");
    typeNote("call first!");
    fireEvent.change(box(), { target: { value: typed } });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(box()).toHaveValue("2");
    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
  });

  it("a corrected quantity saves again", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    const box = () => screen.getByLabelText("Quantity of Tee");
    fireEvent.change(box(), { target: { value: "3,5" } });
    fireEvent.change(box(), { target: { value: "35" } });

    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(saveDraftOrderAction.mock.calls[0]?.[2]).toMatchObject({ lines: [{ quantity: 35 }] });
  });

  it("removing the refused line unblocks Save", async () => {
    saveDraftOrderAction.mockResolvedValue({ ok: true, draft: DTO });
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    fireEvent.change(screen.getByLabelText("Quantity of Tee"), { target: { value: "3,5" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Tee" }));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(saveDraftOrderAction).toHaveBeenCalledTimes(1);
  });

  it("what is typed while a save runs is kept, and stays unsaved (M-5)", async () => {
    let finish: (value: unknown) => void = () => undefined;
    saveDraftOrderAction.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(<DraftOrderEditor draft={DTO} canEdit canMarkPaid t={en} locale="en" />);
    typeNote("a");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    typeNote("ab");
    await act(async () => finish({ ok: true, draft: { ...DTO, version: 3, note: "a" } }));
    expect(note()).toHaveValue("ab");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
  });
});
