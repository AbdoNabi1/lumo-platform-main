import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatCurrency } from "@/lib/format";
import type {
  CustomDiscountDto,
  OrderEditBody,
  OrderEditChanges,
  OrderEditPreview,
} from "@/lib/orders/order-edit";
import { isolateName } from "@/lib/orders/order-timeline";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/**
 * Wave 3b-4b: the custom discount and the choice of telling the customer, through the real edit page, form, dialog and
 * server actions; only the API calls and the session are stand-ins. Every test waits for the settled result on screen.
 */
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  previewOrderEdit: vi.fn(),
  saveOrderEdit: vi.fn(),
  push: vi.fn(),
  locale: "en",
}));
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/order-edit", () => ({
  previewOrderEdit: mocks.previewOrderEdit,
  saveOrderEdit: mocks.saveOrderEdit,
}));
vi.mock("@/app/draft-orders/actions", () => ({
  searchDraftProductsAction: vi.fn(),
  draftProductVariantsAction: vi.fn(),
}));
vi.mock("@/lib/auth/session", () => ({
  readSession: async () => ({ roles: ["operator"], tenantId: "tenant-1", principalId: "staff-1" }),
  highestRole: (roles: readonly string[]) => roles[0],
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: mocks.locale }) }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: OrderEditPage } = await import("./page");

const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const LINE = "bbbbbbbb-0000-4000-8000-000000000001";
const PRODUCT = "cccccccc-0000-4000-8000-000000000001";
const VARIANT = "dddddddd-0000-4000-8000-000000000001";

const LOYAL: CustomDiscountDto = {
  valueType: "percentage",
  value: 10,
  reason: "Loyal",
  amountMinor: 10_000,
};

/** What the order read says of the discount; `"older"` is an API that says nothing of it. */
type OnOrder = CustomDiscountDto | null | "older";

/** 2 x 500.00 and 50.00 shipping. */
function order(discount: OnOrder): OrderDetailDto {
  return {
    id: ORDER_ID,
    orderNumber: "1001",
    currency: "EGP",
    items: [
      {
        id: LINE,
        productId: PRODUCT,
        name: "Tee",
        variantRef: VARIANT,
        sku: "TEE",
        variantTitle: null,
        unitPriceMinor: 50_000,
        quantity: 2,
        lineTotalMinor: 100_000,
        imageUrl: null,
      },
    ],
    totals: {
      subtotalMinor: 100_000,
      discountMinor: 0,
      shippingMinor: 5_000,
      taxMinor: 0,
      totalMinor: 105_000,
      currency: "EGP",
    },
    edit: {
      allowed: true,
      orderVersion: 3,
      ...(discount === "older" ? {} : { customDiscount: discount }),
    },
    edits: [],
  } as unknown as OrderDetailDto;
}

let onOrder: OnOrder = null;

/** What the API would answer for these changes to the order above. */
function previewOf(changes: OrderEditChanges): OrderEditPreview {
  const quantity = changes.lines[0]?.quantity ?? 2;
  const subtotalMinor = quantity * 50_000;
  const present = onOrder === "older" ? null : onOrder;
  const terms = changes.discount === undefined ? present : changes.discount;
  const amountMinor =
    terms === null
      ? 0
      : terms.valueType === "fixed"
        ? Math.min(terms.value, subtotalMinor)
        : Math.round((subtotalMinor * terms.value) / 100);
  const totals = (subtotal: number, discountMinor: number, shippingMinor: number) => ({
    subtotalMinor: subtotal,
    discountMinor,
    shippingMinor,
    shippingDiscountMinor: 0,
    taxMinor: 0,
    taxIncluded: false,
    totalMinor: subtotal - discountMinor + shippingMinor,
  });
  const after = totals(subtotalMinor, amountMinor, changes.shippingMinor ?? 5_000);
  return {
    orderVersion: 3,
    currency: "EGP",
    lines: [],
    before: totals(100_000, present?.amountMinor ?? 0, 5_000),
    after,
    customDiscount:
      terms === null
        ? null
        : { valueType: terms.valueType, value: terms.value, reason: terms.reason, amountMinor },
    differenceMinor: 0,
    stopsFulfilment: false,
    shortages: [],
  };
}

const answersPreview = () =>
  mocks.previewOrderEdit.mockImplementation((_id: string, changes: OrderEditChanges) =>
    Promise.resolve({ outcome: "ok", data: previewOf(changes) }),
  );
const saved = () =>
  mocks.saveOrderEdit.mockImplementation((_id: string, body: OrderEditBody) =>
    Promise.resolve({
      outcome: "ok",
      data: {
        orderId: ORDER_ID,
        attemptId: body.attemptId,
        currency: "EGP",
        beforeTotalMinor: 105_000,
        afterTotalMinor: body.expectedTotalMinor,
        differenceMinor: body.expectedTotalMinor - 105_000,
        at: "2026-12-26T10:00:00.000Z",
      },
    }),
  );

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.locale = "en";
  onOrder = null;
  answersPreview();
  saved();
});

async function show(discount: OnOrder = null) {
  onOrder = discount;
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order(discount) });
  return render(await OrderEditPage({ params: Promise.resolve({ orderId: ORDER_ID }) }));
}

const k = en.orderEdit;
const c = en.orderEdit.custom;
const d = en.draftOrders.editor.discountDialog;
const money = (minor: number, locale: "en" | "ar" = "en") => formatCurrency(locale, minor, "EGP");
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const button = (name: string) => screen.getByRole("button", { name });
const press = (name: string) => fireEvent.click(button(name));
const gone = (name: string) => expect(screen.queryByRole("button", { name })).toBeNull();
const save = (t: Dictionary = en) => button(t.orderEdit.save);
const blockedSave = () => expect(save()).toHaveAttribute("aria-disabled", "true");
const why = (element: HTMLElement) =>
  (element.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
const summary = () => screen.getByRole("region", { name: k.summary });
const toCollect = async (minor: number, locale: "en" | "ar" = "en", t: Dictionary = en) =>
  waitFor(() =>
    expect(screen.getByTestId("collect-after").textContent).toBe(money(minor, locale)),
  ).then(() => expect(save(t)).not.toHaveAttribute("aria-disabled"));
const pressSave = async (t: Dictionary = en) => {
  await act(async () => {
    fireEvent.click(save(t));
  });
};
const sent = (call = 0) => mocks.saveOrderEdit.mock.calls[call]?.[1] as OrderEditBody;
const previewed = () => mocks.previewOrderEdit.mock.calls.at(-1)?.[1] as OrderEditChanges;
/** The card that holds the discount, found by its heading. */
const card = (t: Dictionary = en) =>
  screen.getByRole("heading", { name: t.orderEdit.custom.title }).parentElement
    ?.parentElement as HTMLElement;
const takesOff = (minor: number) => fill(c.takesOff, { amount: isolateName(money(minor)) });
const dialog = () => screen.findByRole("dialog");
const closed = () => waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
/** Longer than the preview's debounce: whatever was going to be asked has been asked. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 600)));

interface Typed {
  readonly percentage?: boolean;
  readonly value?: string;
  readonly reason?: string;
}
/** Opens the dialog with `opener`, types, and presses Apply. */
async function give(typed: Typed, opener: string = c.add) {
  press(opener);
  const box = within(await dialog());
  if (typed.percentage !== undefined) {
    fireEvent.click(box.getByLabelText(typed.percentage ? d.percentage : d.fixed));
  }
  if (typed.value !== undefined) type(box.getByLabelText(d.value), typed.value);
  if (typed.reason !== undefined) type(box.getByLabelText(d.reason), typed.reason);
  fireEvent.click(box.getByRole("button", { name: d.apply }));
}

describe("an API that says nothing of a discount", () => {
  it("shows none, and sends no discount", async () => {
    await show("older");
    gone(c.add);
    expect(screen.queryByRole("heading", { name: c.title })).toBeNull();
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(155_000);
    expect(previewed()).not.toHaveProperty("discount");
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).not.toHaveProperty("discount");
  });
});

describe("what the card shows", () => {
  it("none: a button to add one, and nothing to save", async () => {
    await show(null);
    expect(button(c.add)).toBeInTheDocument();
    gone(c.editLabel);
    blockedSave();
    expect(why(save())).toBe(k.nothing);
  });

  it("the one on the order: its name, value, Edit and Remove, and no amount yet", async () => {
    await show(LOYAL);
    expect(within(card()).getByText("Loyal")).toBeInTheDocument();
    expect(within(card()).getByText("10%")).toBeInTheDocument();
    expect(button(c.editLabel)).toHaveTextContent(c.edit);
    expect(button(c.removeLabel)).toHaveTextContent(c.remove);
    gone(c.add);
    expect(card().textContent).not.toContain(money(10_000));
    expect(why(save())).toBe(k.nothing);
    await settle();
    expect(mocks.previewOrderEdit).not.toHaveBeenCalled();
  });

  it("an amount without a reason: the default name and the money", async () => {
    await show({ valueType: "fixed", value: 2_500, reason: null, amountMinor: 2_500 });
    expect(within(card()).getByText(c.defaultName)).toBeInTheDocument();
    expect(card().textContent).toContain(money(2_500));
  });

  it("says what it takes off from the preview of what is on screen, never from an older one", async () => {
    await show(LOYAL);
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(140_000);
    expect(card().textContent).toContain(takesOff(15_000));
    // the next preview does not answer
    mocks.previewOrderEdit.mockImplementation(() => new Promise(() => undefined));
    await give({ value: "20" }, c.editLabel);
    await closed();
    expect(within(card()).getByText("20%")).toBeInTheDocument();
    expect(card().textContent).not.toContain(money(15_000));
  });
});

describe("adding and changing", () => {
  it("an amount: previewed, shown, and saved exactly as previewed; focus on Edit", async () => {
    await show(null);
    await give({ value: "100" });
    await closed();
    await toCollect(95_000);
    const discount = { valueType: "fixed", value: 10_000, reason: null };
    expect(previewed()).toEqual({ lines: [], add: [], discount });
    expect(button(c.editLabel)).toHaveFocus();
    expect(card().textContent).toContain(takesOff(10_000));
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).toEqual({
      lines: [],
      add: [],
      discount,
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      orderVersion: 3,
      expectedTotalMinor: 95_000,
      notifyCustomer: true,
    });
  });

  it("a percentage with a reason, trimmed", async () => {
    await show(null);
    await give({ percentage: true, value: "25", reason: "  Damaged box  " });
    await toCollect(80_000);
    expect(previewed().discount).toEqual({
      valueType: "percentage",
      value: 25,
      reason: "Damaged box",
    });
    expect(within(card()).getByText("Damaged box")).toBeInTheDocument();
  });

  it.each([
    [false, "٢٥٫٥", 2_550],
    [false, "۲۵", 2_500],
    [true, "١٠", 10],
    [true, "۱۰", 10],
    [true, "100", 100],
    [true, "1", 1],
    [false, "100000", 10_000_000],
    [false, "0.01", 1],
  ])("percentage=%s, %s is %d", async (percentage, value, expected) => {
    await show(null);
    await give({ percentage, value });
    await closed();
    await waitFor(() => expect(mocks.previewOrderEdit).toHaveBeenCalled());
    expect(previewed().discount).toMatchObject({ value: expected });
  });

  it.each([
    [false, ""],
    [false, "0"],
    [false, "0.00"],
    [false, "abc"],
    [false, "10,50"],
    [false, "100000.01"],
    [true, ""],
    [true, "0"],
    [true, "101"],
    [true, "10.5"],
  ])("percentage=%s, %j: Apply says why, and nothing is asked", async (percentage, value) => {
    await show(null);
    press(c.add);
    const box = within(await dialog());
    if (percentage) fireEvent.click(box.getByLabelText(d.percentage));
    const field = box.getByLabelText(d.value);
    type(field, value);
    expect(field).not.toHaveAttribute("aria-invalid");
    const apply = box.getByRole("button", { name: d.apply });
    expect(apply).toBeEnabled();
    fireEvent.click(apply);
    const said = percentage
      ? c.percentError
      : fill(c.amountError, { max: isolateName(money(10_000_000)) });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(why(field)).toBe(said);
    expect(field).toHaveFocus();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await settle();
    expect(mocks.previewOrderEdit).not.toHaveBeenCalled();
    // put right, the message goes
    type(field, "5");
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(box.queryByText(said)).toBeNull();
  });

  it("the reason is at most 255 characters", async () => {
    await show(null);
    press(c.add);
    expect(within(await dialog()).getByLabelText(d.reason)).toHaveAttribute("maxlength", "255");
  });

  it("changing the one on the order: the dialog starts from it", async () => {
    await show(LOYAL);
    press(c.editLabel);
    const box = within(await dialog());
    expect(box.getByLabelText(d.percentage)).toBeChecked();
    expect(box.getByLabelText<HTMLInputElement>(d.value).value).toBe("10");
    expect(box.getByLabelText<HTMLInputElement>(d.reason).value).toBe("Loyal");
    type(box.getByLabelText(d.value), "20");
    fireEvent.click(box.getByRole("button", { name: d.apply }));
    await toCollect(85_000);
    expect(previewed().discount).toEqual({
      valueType: "percentage",
      value: 20,
      reason: "Loyal",
    });
  });

  it("the reason alone changes it", async () => {
    await show(LOYAL);
    await give({ reason: "Late parcel" }, c.editLabel);
    await toCollect(95_000);
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).toMatchObject({
      lines: [],
      add: [],
      discount: { valueType: "percentage", value: 10, reason: "Late parcel" },
    });
  });

  it("back to what is on the order asks nothing", async () => {
    await show(LOYAL);
    await give({ value: "20" }, c.editLabel);
    await toCollect(85_000);
    await give({ value: "10", reason: "  Loyal " }, c.editLabel);
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    blockedSave();
  });

  it("a blank reason is none", async () => {
    await show({ valueType: "fixed", value: 2_500, reason: null, amountMinor: 2_500 });
    await give({ reason: "   " }, c.editLabel);
    await closed();
    expect(why(save())).toBe(k.nothing);
  });

  it("the discount stays off a save that changes only the lines", async () => {
    await show(LOYAL);
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(140_000);
    expect(previewed()).not.toHaveProperty("discount");
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).not.toHaveProperty("discount");
  });
});

describe("removing", () => {
  it("the one on the order: Removed and Undo, sent as null; Undo takes it back", async () => {
    await show(LOYAL);
    press(c.removeLabel);
    expect(button(c.undoLabel)).toHaveFocus();
    expect(within(card()).getByText(c.removed)).toBeInTheDocument();
    gone(c.add);
    await toCollect(105_000);
    expect(previewed()).toEqual({ lines: [], add: [], discount: null });
    press(c.undoLabel);
    expect(button(c.editLabel)).toHaveFocus();
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    expect(within(card()).queryByText(c.removed)).toBeNull();
    press(c.removeLabel);
    await toCollect(105_000);
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent().discount).toBeNull();
    expect(sent()).toHaveProperty("discount");
  });

  it("one just added: Add discount again, and nothing is sent", async () => {
    await show(null);
    await give({ value: "100" });
    await toCollect(95_000);
    press(c.removeLabel);
    expect(button(c.add)).toHaveFocus();
    expect(within(card()).queryByText(c.removed)).toBeNull();
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(155_000);
    expect(previewed()).not.toHaveProperty("discount");
  });

  it("from inside the dialog", async () => {
    await show(LOYAL);
    press(c.editLabel);
    fireEvent.click(within(await dialog()).getByRole("button", { name: d.remove }));
    await closed();
    await waitFor(() => expect(button(c.undoLabel)).toHaveFocus());
    await toCollect(105_000);
    expect(previewed().discount).toBeNull();
  });
});

describe("the dialog on a page with a form", () => {
  it.each([
    [null, c.add],
    [LOYAL, c.editLabel],
  ] as const)("closed without applying: focus back on the button", async (discount, opener) => {
    await show(discount);
    button(opener).focus();
    press(opener);
    fireEvent.click(within(await dialog()).getByRole("button", { name: d.cancel }));
    await closed();
    expect(button(opener)).toHaveFocus();
  });

  it("Enter neither saves nor loses what was typed", async () => {
    await show(null);
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(155_000);
    press(c.add);
    const field = within(await dialog()).getByLabelText<HTMLInputElement>(d.value);
    type(field, "12");
    // no form around it in the document, so the key submits nothing
    expect(field.closest("form")).toBeNull();
    await act(async () => {
      fireEvent.keyDown(field, { key: "Enter" });
    });
    expect(field.value).toBe("12");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });
});

describe("what is said", () => {
  it("how a percentage and an amount behave, only with a discount given by hand", async () => {
    await show(null);
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(155_000);
    expect(within(summary()).getByText(k.promotions)).toBeInTheDocument();
    expect(within(summary()).queryByText(c.follows)).toBeNull();
    await give({ value: "100" });
    await toCollect(145_000);
    expect(within(summary()).getByText(c.follows)).toBeInTheDocument();
  });

  const outOfRange = { outcome: "invalid", code: "TOTAL_OUT_OF_RANGE", message: "x", fields: [] };

  it("nothing left to collect, when the preview refuses a total with a discount on", async () => {
    await show(null);
    mocks.previewOrderEdit.mockResolvedValue(outOfRange);
    await give({ percentage: true, value: "100" });
    expect(await within(summary()).findByText(c.nothingLeft)).toBeInTheDocument();
    blockedSave();
  });

  it("the same from the save", async () => {
    await show(LOYAL);
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(140_000);
    mocks.saveOrderEdit.mockResolvedValue(outOfRange);
    await pressSave();
    expect(await screen.findByRole("alert")).toHaveTextContent(c.nothingLeft);
  });

  it("without a discount the total's own sentence stays", async () => {
    await show(LOYAL);
    mocks.previewOrderEdit.mockResolvedValue(outOfRange);
    press(c.removeLabel);
    expect(await within(summary()).findByText(k.errors.TOTAL_OUT_OF_RANGE)).toBeInTheDocument();
    expect(screen.queryByText(c.nothingLeft)).toBeNull();
  });

  const refusedDiscount = {
    outcome: "invalid",
    code: "VALIDATION",
    message: "x",
    fields: [{ field: "discount", message: "no" }],
  };

  it("a discount the preview refuses: said at the card, focus on its button", async () => {
    await show(null);
    mocks.previewOrderEdit.mockResolvedValue(refusedDiscount);
    await give({ value: "100" });
    expect(await within(card()).findByText(c.refused)).toBeInTheDocument();
    expect(button(c.editLabel)).toHaveFocus();
    expect(why(button(c.editLabel))).toBe(c.refused);
    expect(within(summary()).getByText(k.previewFailed)).toBeInTheDocument();
    expect(screen.queryByText(k.errors.VALIDATION)).toBeNull();
    blockedSave();
  });

  it("a discount the save refuses: said at the card until it changes", async () => {
    await show(null);
    await give({ value: "100" });
    await toCollect(95_000);
    mocks.saveOrderEdit.mockResolvedValue(refusedDiscount);
    save().focus();
    await pressSave();
    expect(await screen.findByRole("alert")).toHaveTextContent(k.errors.generic);
    expect(within(card()).getByText(c.refused)).toBeInTheDocument();
    expect(button(c.editLabel)).toHaveFocus();
    await give({ value: "50" }, c.editLabel);
    await toCollect(100_000);
    expect(screen.queryByText(c.refused)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("saving a discount", () => {
  const unavailable = {
    outcome: "error",
    message: "x",
    status: 503,
    code: "ORDER_EDIT_UNAVAILABLE",
  };

  it("another discount is another attempt; the same one is the same", async () => {
    await show(null);
    await give({ value: "100" });
    await toCollect(95_000);
    mocks.saveOrderEdit.mockResolvedValue(unavailable);
    await pressSave();
    await pressSave();
    expect(sent(1).attemptId).toBe(sent(0).attemptId);
    // the same total, so only the discount tells the two apart
    await give({ reason: "Late" }, c.editLabel);
    await toCollect(95_000);
    await pressSave();
    expect(sent(2).attemptId).not.toBe(sent(0).attemptId);
  });

  it("after a lost answer the card is locked, and Try again sends the same body", async () => {
    await show(null);
    await give({ value: "100" });
    await toCollect(95_000);
    mocks.saveOrderEdit.mockResolvedValueOnce({ outcome: "error", message: "down" });
    await pressSave();
    expect(await screen.findByRole("alert")).toHaveTextContent(k.lost);
    expect(button(c.editLabel)).toBeDisabled();
    expect(button(c.removeLabel)).toBeDisabled();
    await act(async () => {
      fireEvent.click(button(k.retry));
    });
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent(1)).toEqual(sent(0));
  });
});

describe("in Arabic", () => {
  it("reads in Arabic and saves the same way", async () => {
    mocks.locale = "ar";
    await show(null);
    const a = ar.orderEdit.custom;
    const box = ar.draftOrders.editor.discountDialog;
    press(a.add);
    const open = within(await dialog());
    fireEvent.click(open.getByLabelText(box.percentage));
    fireEvent.click(open.getByRole("button", { name: box.apply }));
    expect(open.getByText(a.percentError)).toBeInTheDocument();
    type(open.getByLabelText(box.value), "١٠");
    fireEvent.click(open.getByRole("button", { name: box.apply }));
    await toCollect(95_000, "ar", ar);
    expect(within(card(ar)).getByText(a.defaultName)).toBeInTheDocument();
    expect(card(ar).textContent).toContain(
      fill(a.takesOff, { amount: isolateName(money(10_000, "ar")) }),
    );
    expect(button(a.editLabel)).toHaveTextContent(a.edit);
    expect(screen.getByText(a.follows)).toBeInTheDocument();
    await pressSave(ar);
    expect(await screen.findByText(ar.orderEdit.saved)).toBeInTheDocument();
    expect(sent().discount).toEqual({ valueType: "percentage", value: 10, reason: null });
  });
});

describe("the updated order for the customer", () => {
  const box = (t: Dictionary = en) =>
    screen.getByRole<HTMLInputElement>("checkbox", { name: t.orderEdit.notify });
  const raise = async () => {
    type(screen.getByLabelText(fill(k.quantity, { item: "Tee" })), "3");
    await toCollect(155_000);
  };
  const unavailable = {
    outcome: "error",
    message: "x",
    status: 503,
    code: "ORDER_EDIT_UNAVAILABLE",
  };

  it("an API that says nothing of a discount: no box, and no choice is sent", async () => {
    await show("older");
    expect(screen.queryByRole("checkbox")).toBeNull();
    await raise();
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).not.toHaveProperty("notifyCustomer");
  });

  it("is ticked, says what it does, and goes with the save and never with the preview", async () => {
    await show(null);
    expect(box()).toBeChecked();
    expect(why(box())).toBe(k.notifyHint);
    await raise();
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent().notifyCustomer).toBe(true);
    for (const [, changes] of mocks.previewOrderEdit.mock.calls) {
      expect(changes).not.toHaveProperty("notifyCustomer");
    }
  });

  it("unticked is sent as no", async () => {
    await show(null);
    fireEvent.click(box());
    await raise();
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent().notifyCustomer).toBe(false);
  });

  it("is not a change: alone it saves nothing and asks nothing", async () => {
    await show(null);
    fireEvent.click(box());
    blockedSave();
    expect(why(save())).toBe(k.nothing);
    await pressSave();
    await settle();
    expect(mocks.previewOrderEdit).not.toHaveBeenCalled();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });

  it("belongs to the attempt: another choice is another attempt, and needs no new preview", async () => {
    await show(null);
    await raise();
    mocks.saveOrderEdit.mockResolvedValue(unavailable);
    await pressSave();
    await pressSave();
    expect(sent(1).attemptId).toBe(sent(0).attemptId);
    fireEvent.click(box());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(save()).not.toHaveAttribute("aria-disabled");
    await pressSave();
    expect(sent(2).notifyCustomer).toBe(false);
    expect(sent(2).attemptId).not.toBe(sent(0).attemptId);
    expect(mocks.previewOrderEdit).toHaveBeenCalledTimes(1);
  });

  it("after a lost answer the box is locked, and Try again sends the same choice", async () => {
    await show(null);
    fireEvent.click(box());
    await raise();
    mocks.saveOrderEdit.mockResolvedValueOnce({ outcome: "error", message: "down" });
    await pressSave();
    expect(await screen.findByRole("alert")).toHaveTextContent(k.lost);
    expect(box()).toBeDisabled();
    expect(box()).not.toBeChecked();
    await act(async () => {
      fireEvent.click(button(k.retry));
    });
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent(1)).toEqual(sent(0));
    expect(sent(1).notifyCustomer).toBe(false);
  });

  it("in Arabic", async () => {
    mocks.locale = "ar";
    await show(null);
    expect(box(ar)).toBeChecked();
    expect(why(box(ar))).toBe(ar.orderEdit.notifyHint);
  });
});
