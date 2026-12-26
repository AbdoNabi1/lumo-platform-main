import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatCurrency } from "@/lib/format";
import {
  orderEditFactsOf,
  type OrderEditBody,
  type OrderEditChanges,
  type OrderEditPreview,
} from "@/lib/orders/order-edit";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/**
 * Wave 3b-4a: the real edit page, form and server actions; only the API calls, the session and the picker's reads are
 * stand-ins. Every test waits for the settled result on screen.
 */
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  previewOrderEdit: vi.fn(),
  saveOrderEdit: vi.fn(),
  searchDraftProductsAction: vi.fn(),
  draftProductVariantsAction: vi.fn(),
  revalidatePath: vi.fn(),
  push: vi.fn(),
  role: "operator",
  locale: "en",
}));
vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/order-edit", () => ({
  previewOrderEdit: mocks.previewOrderEdit,
  saveOrderEdit: mocks.saveOrderEdit,
}));
vi.mock("@/app/draft-orders/actions", () => ({
  searchDraftProductsAction: mocks.searchDraftProductsAction,
  draftProductVariantsAction: mocks.draftProductVariantsAction,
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
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const { default: OrderEditPage } = await import("./page");
const { OrderEditForm } = await import("@/components/orders/edit/order-edit-form");

const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const SMALL = "bbbbbbbb-0000-4000-8000-000000000001";
const LARGE = "bbbbbbbb-0000-4000-8000-000000000002";
const TEE = "cccccccc-0000-4000-8000-000000000001";
const V_SMALL = "dddddddd-0000-4000-8000-000000000001";
const V_LARGE = "dddddddd-0000-4000-8000-000000000002";
const CAP = "cccccccc-0000-4000-8000-000000000002";
const V_CAP = "dddddddd-0000-4000-8000-000000000003";
const PRICES: Record<string, number> = { [V_SMALL]: 50_000, [V_LARGE]: 60_000, [V_CAP]: 2_000 };

const item = (id: string, variantRef: string, variantTitle: string, quantity: number) => ({
  id,
  productId: TEE,
  name: "Tee",
  variantRef,
  sku: `TEE-${variantTitle}`,
  variantTitle,
  unitPriceMinor: PRICES[variantRef] ?? 0,
  quantity,
  lineTotalMinor: (PRICES[variantRef] ?? 0) * quantity,
  imageUrl: null,
});

/** Two sizes of one product: 2 small at 500.00 and 1 large at 600.00, 50.00 shipping. */
function order(over: Partial<OrderDetailDto> = {}): OrderDetailDto {
  return {
    id: ORDER_ID,
    orderNumber: "1001",
    currency: "EGP",
    items: [item(SMALL, V_SMALL, "Small", 2), item(LARGE, V_LARGE, "Large", 1)],
    totals: {
      subtotalMinor: 160_000,
      discountMinor: 0,
      shippingMinor: 5_000,
      taxMinor: 0,
      totalMinor: 165_000,
      currency: "EGP",
    },
    edit: { allowed: true, orderVersion: 3 },
    edits: [],
    ...over,
  } as unknown as OrderDetailDto;
}

const totals = (subtotalMinor: number, shippingMinor: number) => ({
  subtotalMinor,
  discountMinor: 0,
  shippingMinor,
  shippingDiscountMinor: 0,
  taxMinor: 0,
  taxIncluded: false,
  totalMinor: subtotalMinor + shippingMinor,
});

/** What the API would answer for these changes to the order above. */
function previewOf(
  changes: OrderEditChanges,
  over: Partial<OrderEditPreview> = {},
): OrderEditPreview {
  const stored = order().items;
  const lines = [
    ...stored.flatMap((one) => {
      const quantity =
        changes.lines.find((line) => line.orderItemId === one.id)?.quantity ?? one.quantity;
      return quantity === 0
        ? []
        : [
            {
              orderItemId: one.id,
              productId: one.productId,
              variantId: one.variantRef,
              name: one.name,
              variantTitle: one.variantTitle,
              sku: one.sku,
              unitPriceMinor: one.unitPriceMinor,
              quantity,
              discountMinor: 0,
            },
          ];
    }),
    ...changes.add.map((line) => ({
      orderItemId: null,
      productId: line.productId,
      variantId: line.variantId,
      name: "Cap",
      variantTitle: null,
      sku: "CAP-1",
      unitPriceMinor: PRICES[line.variantId] ?? 0,
      quantity: line.quantity,
      discountMinor: 0,
    })),
  ];
  const subtotal = lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
  const after = totals(subtotal, changes.shippingMinor ?? 5_000);
  return {
    orderVersion: 3,
    currency: "EGP",
    lines,
    before: totals(160_000, 5_000),
    after,
    differenceMinor: after.totalMinor - 165_000,
    stopsFulfilment: false,
    shortages: [],
    ...over,
  };
}

const answersPreview = (over: Partial<OrderEditPreview> = {}) =>
  mocks.previewOrderEdit.mockImplementation((_id: string, changes: OrderEditChanges) =>
    Promise.resolve({ outcome: "ok", data: previewOf(changes, over) }),
  );
const saved = () =>
  mocks.saveOrderEdit.mockImplementation((_id: string, body: OrderEditBody) =>
    Promise.resolve({
      outcome: "ok",
      data: {
        orderId: ORDER_ID,
        attemptId: body.attemptId,
        currency: "EGP",
        beforeTotalMinor: 165_000,
        afterTotalMinor: body.expectedTotalMinor,
        differenceMinor: body.expectedTotalMinor - 165_000,
        at: "2026-12-26T10:00:00.000Z",
      },
    }),
  );

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
  mocks.role = "operator";
  mocks.locale = "en";
  answersPreview();
  saved();
});

const page = () => OrderEditPage({ params: Promise.resolve({ orderId: ORDER_ID }) });
async function show(over: Partial<OrderDetailDto> = {}) {
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order(over) });
  return render(await page());
}

const k = en.orderEdit;
const money = (minor: number, locale: "en" | "ar" = "en") => formatCurrency(locale, minor, "EGP");
const fill = (template: string, values: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);
const quantityOf = (name: string, t: Dictionary = en) =>
  screen.getByLabelText<HTMLInputElement>(fill(t.orderEdit.quantity, { item: name }));
const SMALL_NAME = "Tee (Small)";
const LARGE_NAME = "Tee (Large)";
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const remove = (name: string) => press(fill(k.remove, { item: name }));
const undo = (name: string) => press(fill(k.undo, { item: name }));
const fee = (t: Dictionary = en) => screen.getByLabelText<HTMLInputElement>(t.orderEdit.shipping);
const save = (t: Dictionary = en) => screen.getByRole("button", { name: t.orderEdit.save });
const blockedSave = () => expect(save()).toHaveAttribute("aria-disabled", "true");
/** The reason a disabled Save gives, as it is read out. */
const why = (button: HTMLElement) =>
  (button.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
const summary = () => screen.getByRole("region", { name: k.summary });
/** The "to collect on delivery" amount after the edit. */
const toCollect = async (minor: number, t: Dictionary = en, locale: "en" | "ar" = "en") =>
  waitFor(() =>
    expect(screen.getByTestId("collect-after").textContent).toBe(money(minor, locale)),
  ).then(() => expect(save(t)).not.toHaveAttribute("aria-disabled"));
const sent = (call = 0) => mocks.saveOrderEdit.mock.calls[call]?.[1] as OrderEditBody;
const pressSave = async (t: Dictionary = en) => {
  await act(async () => {
    fireEvent.click(save(t));
  });
};
const alert = () => screen.findByRole("alert");

async function choose(product: { id: string; title: string }, variantId: string) {
  mocks.searchDraftProductsAction.mockResolvedValue([
    {
      id: product.id,
      title: product.title,
      imageUrl: null,
      variantCount: 1,
      priceMinor: PRICES[variantId] ?? 0,
      currency: "EGP",
    },
  ]);
  mocks.draftProductVariantsAction.mockResolvedValue([
    {
      productId: product.id,
      variantId,
      title: product.title,
      variantTitle: null,
      sku: "CAP-1",
      priceMinor: PRICES[variantId] ?? 0,
      currency: "EGP",
      imageUrl: null,
    },
  ]);
  press(k.addProduct);
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(await within(dialog).findByRole("button", { name: new RegExp(product.title) }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("who sees what", () => {
  it.each(["operator", "admin"])("%s gets the form", async (role) => {
    mocks.role = role;
    await show();
    expect(screen.getByRole("heading", { level: 1, name: k.title })).toBeInTheDocument();
    expect(quantityOf(SMALL_NAME).value).toBe("2");
    expect(quantityOf(LARGE_NAME).value).toBe("1");
    expect(fee().value).toBe("50.00");
    expect(save()).toHaveAttribute("aria-disabled", "true");
    expect(why(save())).toBe(k.nothing);
  });

  it("a viewer is told it is locked", async () => {
    mocks.role = "viewer";
    await show();
    expect(screen.getByRole("note")).toHaveTextContent(k.locked);
    expect(screen.queryByRole("button", { name: k.save })).toBeNull();
  });

  it.each(["closed", "payment", "shipped", "label", "records", "unsupported"] as const)(
    "blocked by %s: the reason and a link back",
    async (blockedBy) => {
      await show({ edit: { allowed: false, blockedBy } });
      expect(screen.getByRole("note")).toHaveTextContent(k.blocked[blockedBy]);
      expect(screen.getByRole("link", { name: k.back })).toHaveAttribute(
        "href",
        `/orders/${ORDER_ID}`,
      );
      expect(screen.queryByRole("button", { name: k.save })).toBeNull();
    },
  );

  it.each([
    ["an older API", undefined, "outdated"],
    ["an API without the version", { allowed: true }, "outdated"],
    ["a verdict that could not be read", { allowed: false }, "unreadable"],
  ] as const)("%s", async (_name, edit, sentence) => {
    await show({ edit });
    expect(screen.getByRole("note")).toHaveTextContent(k[sentence]);
    expect(screen.queryByRole("button", { name: k.save })).toBeNull();
  });

  it.each([
    ["not_found", en.orderDetail.notFound],
    ["unauthorized", en.orderDetail.unauthorized],
    ["error", en.orderDetail.error],
  ])("an order that answers %s", async (outcome, message) => {
    mocks.fetchOrder.mockResolvedValue({ outcome, message: "x" });
    render(await page());
    expect(screen.getByRole("note")).toHaveTextContent(message);
    // a reload after a lost save can land here, without the form that said it was lost
    expect(screen.queryByText(k.unread) !== null).toBe(outcome === "error");
  });

  it("the same in Arabic", async () => {
    mocks.locale = "ar";
    mocks.fetchOrder.mockResolvedValue({ outcome: "error", message: "x" });
    render(await page());
    expect(screen.getByText(ar.orderEdit.unread)).toBeInTheDocument();
  });
});

describe("what is changed", () => {
  it("raise: the new total, then Save sends exactly what was previewed", async () => {
    await show();
    type(quantityOf(SMALL_NAME), "3");
    await toCollect(215_000);
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).toEqual({
      lines: [{ orderItemId: SMALL, quantity: 3 }],
      add: [],
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      orderVersion: 3,
      expectedTotalMinor: 215_000,
    });
    expect(mocks.previewOrderEdit.mock.calls.at(-1)?.[1]).toEqual({
      lines: [{ orderItemId: SMALL, quantity: 3 }],
      add: [],
    });
  });

  it("lower, with a reason typed for staff", async () => {
    await show();
    type(quantityOf(SMALL_NAME), "1");
    type(screen.getByLabelText(k.reason), "  phoned  ");
    await toCollect(115_000);
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).toMatchObject({
      lines: [{ orderItemId: SMALL, quantity: 1 }],
      reason: "phoned",
    });
  });

  it("remove stays on screen struck through, and Undo takes it back to nothing changed", async () => {
    await show();
    remove(LARGE_NAME);
    await toCollect(105_000);
    expect(screen.getByText(k.removedBadge)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: fill(k.undo, { item: LARGE_NAME }) })).toHaveFocus();
    expect(screen.queryByLabelText(fill(k.quantity, { item: LARGE_NAME }))).toBeNull();
    undo(LARGE_NAME);
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    expect(quantityOf(LARGE_NAME).value).toBe("1");
    blockedSave();
    await pressSave();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
    expect(document.activeElement).not.toBe(document.body);
  });

  it("add a product: a New line at today's price", async () => {
    await show();
    await choose({ id: CAP, title: "Cap" }, V_CAP);
    await toCollect(167_000);
    expect(screen.getByText(k.newBadge)).toBeInTheDocument();
    const priced = fill(k.catalogPrice, { price: money(2_000) }).replace(/\s/g, " ");
    expect(screen.getByText(priced)).toBeInTheDocument();
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent().add).toEqual([{ productId: CAP, variantId: V_CAP, quantity: 1 }]);
    expect(sent().lines).toEqual([]);
  });

  it("Enter in a field saves nothing", async () => {
    await show();
    type(quantityOf(SMALL_NAME), "3");
    await toCollect(215_000);
    // `false`: the key's default, the implicit submit, was taken away
    expect(fireEvent.keyDown(quantityOf(SMALL_NAME), { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(fee(), { key: "Enter" })).toBe(false);
    expect(fireEvent.keyDown(save(), { key: "Enter" })).toBe(true);
  });

  it("a new line is taken off again without a trace", async () => {
    await show();
    await choose({ id: CAP, title: "Cap" }, V_CAP);
    await toCollect(167_000);
    remove("Cap");
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    expect(screen.queryByLabelText(fill(k.quantity, { item: "Cap" }))).toBeNull();
  });

  it("adding a variant that is already a line raises that line", async () => {
    await show();
    await choose({ id: TEE, title: "Tee" }, V_SMALL);
    await toCollect(215_000);
    expect(quantityOf(SMALL_NAME).value).toBe("3");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.queryByText(k.newBadge)).toBeNull();
  });

  it("adding a removed variant undoes the removal", async () => {
    await show();
    remove(SMALL_NAME);
    await toCollect(65_000);
    await choose({ id: TEE, title: "Tee" }, V_SMALL);
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    expect(quantityOf(SMALL_NAME).value).toBe("2");
    expect(screen.queryByText(k.removedBadge)).toBeNull();
  });

  it("a fee typed in Arabic digits", async () => {
    await show();
    type(fee(), "٧٠٫٥");
    await toCollect(167_050);
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent()).toMatchObject({ lines: [], add: [], shippingMinor: 7_050 });
  });

  it.each(["", "abc", "10,50", "99999999999"])(
    "a fee of %j is an error under the field, never 0",
    async (text) => {
      await show();
      type(quantityOf(SMALL_NAME), "3");
      await toCollect(215_000);
      type(fee(), text);
      expect(fee()).toHaveAttribute("aria-invalid", "true");
      expect(why(fee())).toContain(fill(k.feeError, { currency: "EGP" }));
      blockedSave();
      expect(why(save())).toBe(k.why.fee);
      // no old total beside the new lines
      expect(screen.queryByTestId("collect-after")).toBeNull();
      await pressSave();
      expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
      for (const [, changes] of mocks.previewOrderEdit.mock.calls) {
        expect((changes as OrderEditChanges).shippingMinor).not.toBe(0);
      }
    },
  );
});

describe("two variants of one product without a variant title", () => {
  const untitled = (id: string, variantRef: string, sku: string, name = "Tee") => ({
    ...item(id, variantRef, "x", 1),
    name,
    sku,
    variantTitle: null,
  });

  it("are told apart by their SKU in every label, the removed one too", async () => {
    await show({
      items: [untitled(SMALL, V_SMALL, "TEE-A"), untitled(LARGE, V_LARGE, "TEE-B")],
    });
    expect(quantityOf("Tee (TEE-A)").value).toBe("1");
    expect(quantityOf("Tee (TEE-B)").value).toBe("1");
    remove("Tee (TEE-B)");
    expect(
      screen.getByRole("button", { name: fill(k.undo, { item: "Tee (TEE-B)" }) }),
    ).toBeInTheDocument();
    expect(quantityOf("Tee (TEE-A)").value).toBe("1");
  });

  it("also when the second one is only now added", async () => {
    await show({ items: [untitled(SMALL, V_SMALL, "CAP-RED", "Cap")] });
    expect(quantityOf("Cap").value).toBe("1");
    await choose({ id: CAP, title: "Cap" }, V_CAP);
    expect(quantityOf("Cap (CAP-RED)").value).toBe("1");
    expect(quantityOf("Cap (CAP-1)").value).toBe("1");
  });

  it("a product with one variant on the order shows no SKU in its labels", async () => {
    await show({
      items: [untitled(SMALL, V_SMALL, "TEE-A"), untitled(LARGE, V_LARGE, "CAP-9", "Cap")],
    });
    expect(quantityOf("Tee").value).toBe("1");
    expect(quantityOf("Cap").value).toBe("1");
  });
});

describe("the preview", () => {
  const held = () => {
    const waiting: ((preview?: Partial<OrderEditPreview>) => void)[] = [];
    mocks.previewOrderEdit.mockImplementation(
      (_id: string, changes: OrderEditChanges) =>
        new Promise((resolve) => {
          waiting.push((over) => resolve({ outcome: "ok", data: previewOf(changes, over) }));
        }),
    );
    return waiting;
  };

  it("Save waits for it, and an older answer that arrives late is dropped", async () => {
    await show();
    const waiting = held();
    type(quantityOf(SMALL_NAME), "3");
    blockedSave();
    expect(why(save())).toBe(k.why.working);
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(within(summary()).getByText(k.working)).toBeInTheDocument();
    await pressSave();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
    type(quantityOf(SMALL_NAME), "4");
    await waitFor(() => expect(waiting).toHaveLength(2));
    await act(async () => waiting[1]?.());
    await toCollect(265_000);
    await act(async () => waiting[0]?.());
    await toCollect(265_000);
    expect(screen.queryByText(k.working)).toBeNull();

    // a change after a preview: the old total is gone and Save waits again
    type(quantityOf(SMALL_NAME), "5");
    blockedSave();
    expect(why(save())).toBe(k.why.working);
    expect(screen.queryByTestId("collect-after")).toBeNull();
    await pressSave();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });

  it("one that fails says so and can be tried again", async () => {
    await show();
    mocks.previewOrderEdit.mockResolvedValue({ outcome: "error", message: "down" });
    type(quantityOf(SMALL_NAME), "3");
    expect(await within(summary()).findByText(k.previewFailed)).toBeInTheDocument();
    blockedSave();
    expect(why(save())).toBe(k.why.failed);
    answersPreview();
    press(k.retry);
    await toCollect(215_000);
    expect(screen.queryByText(k.previewFailed)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  });

  it.each([
    "VARIANT_ALREADY_ON_ORDER",
    "PRODUCT_UNAVAILABLE",
    "TOTAL_OUT_OF_RANGE",
    "CURRENCY_MISMATCH",
    "EMPTY_ORDER",
  ] as const)("refused as %s: its own sentence", async (code) => {
    await show();
    mocks.previewOrderEdit.mockResolvedValue({
      outcome: "invalid",
      code,
      message: "x",
      fields: [],
    });
    type(quantityOf(SMALL_NAME), "3");
    expect(await within(summary()).findByText(k.errors[code])).toBeInTheDocument();
    blockedSave();
  });

  it("NOTHING_CHANGED is not an error", async () => {
    await show();
    mocks.previewOrderEdit.mockResolvedValue({
      outcome: "invalid",
      code: "NOTHING_CHANGED",
      message: "x",
      fields: [],
    });
    type(quantityOf(SMALL_NAME), "3");
    expect(await within(summary()).findByText(k.nothing)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    blockedSave();
  });

  it("says what Save does: promotions stay, preparing stops", async () => {
    await show();
    answersPreview({ stopsFulfilment: true });
    type(quantityOf(SMALL_NAME), "3");
    await toCollect(215_000);
    expect(within(summary()).getByText(k.stopsFulfilment)).toBeInTheDocument();
    expect(within(summary()).getByText(k.promotions)).toBeInTheDocument();
  });

  it("the summary's amounts stand apart, and may wrap only at the space after the currency", async () => {
    await ready();
    const table = within(summary()).getByRole("table");
    expect(table).toHaveClass("gap-x-3");
    const amounts = within(table)
      .getAllByRole("cell")
      .map((cell) => cell.textContent ?? "");
    expect(amounts).toContain(money(215_000).replace(/\u00a0/g, " "));
    expect(amounts.join("")).not.toContain("\u00a0");
  });

  it("a shortage is named under its line and Save is off", async () => {
    await show();
    answersPreview({
      shortages: [
        {
          productId: TEE,
          variantId: V_LARGE,
          requested: 3,
          available: 2,
          name: "Tee",
          variantTitle: "Large",
        },
      ],
    });
    type(quantityOf(LARGE_NAME), "4");
    const said = fill(k.shortage, { requested: "3", available: "2" });
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(quantityOf(LARGE_NAME)).toHaveAttribute("aria-invalid", "true");
    expect(why(quantityOf(LARGE_NAME))).toContain(said);
    expect(quantityOf(SMALL_NAME)).not.toHaveAttribute("aria-invalid");
    blockedSave();
    expect(why(save())).toBe(k.why.shortage);
    await pressSave();
    expect(mocks.saveOrderEdit).not.toHaveBeenCalled();
  });

  it("another version of the order locks the form", async () => {
    await show();
    answersPreview({ orderVersion: 4 });
    type(quantityOf(SMALL_NAME), "3");
    expect(await alert()).toHaveTextContent(k.moved);
    expect(screen.getByRole("button", { name: k.reload })).toHaveFocus();
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    blockedSave();
    expect(why(save())).toBe(k.moved);
    // no total of an order that is no longer this one
    expect(screen.queryByTestId("collect-after")).toBeNull();
  });

  it("an order that may no longer be edited says why", async () => {
    await show();
    mocks.previewOrderEdit.mockResolvedValue({
      outcome: "conflict",
      code: "ORDER_NOT_EDITABLE",
      message: "x",
      body: { code: "ORDER_NOT_EDITABLE", blockedBy: "label" },
    });
    type(quantityOf(SMALL_NAME), "3");
    expect(await alert()).toHaveTextContent(k.blocked.label);
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    expect(screen.getByRole("link", { name: k.viewOrder })).toHaveAttribute(
      "href",
      `/orders/${ORDER_ID}`,
    );
  });
});

/** A form with one change and its preview shown. */
async function ready(over: Partial<OrderDetailDto> = {}) {
  await show(over);
  type(quantityOf(SMALL_NAME), "3");
  await toCollect(215_000);
}

const refusedWith = (code: string, body: Record<string, unknown> = {}) =>
  mocks.saveOrderEdit.mockResolvedValue({
    outcome: "conflict",
    code,
    message: "x",
    body: { code, ...body },
  });

describe("saving", () => {
  it("locks while pending and after success, and a double press saves once", async () => {
    await ready();
    let finish: (() => void) | undefined;
    mocks.saveOrderEdit.mockImplementation(
      (_id: string, body: OrderEditBody) =>
        new Promise((resolve) => {
          finish = () =>
            resolve({
              outcome: "ok",
              data: {
                orderId: ORDER_ID,
                attemptId: body.attemptId,
                currency: "EGP",
                beforeTotalMinor: 165_000,
                afterTotalMinor: 215_000,
                differenceMinor: 50_000,
                at: "2026-12-26T10:00:00.000Z",
              },
            });
        }),
    );
    save().focus();
    await act(async () => {
      fireEvent.click(save());
      fireEvent.click(save());
    });
    const saving = screen.getByRole("button", { name: k.saving });
    expect(saving).toHaveAttribute("aria-disabled", "true");
    expect(saving).toHaveFocus();
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    await act(async () => finish?.());
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    blockedSave();
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    await pressSave();
    expect(mocks.saveOrderEdit).toHaveBeenCalledTimes(1);
    expect(mocks.push).toHaveBeenCalledWith(`/orders/${ORDER_ID}#order-title`);
    expect(mocks.revalidatePath.mock.calls.map(([path]) => path as string)).toEqual([
      "/orders",
      `/orders/${ORDER_ID}`,
    ]);
  });

  it.each([
    "ORDER_EDIT_MISMATCH",
    "UNKNOWN_LINE",
    "DUPLICATE_LINE",
    "VARIANT_ALREADY_ON_ORDER",
    "EMPTY_ORDER",
    "TOO_MANY_LINES",
    "NOTHING_CHANGED",
    "TOTAL_OUT_OF_RANGE",
    "CURRENCY_MISMATCH",
    "PRODUCT_UNAVAILABLE",
    "VALIDATION",
  ] as const)("refused as %s: its sentence, and focus on it", async (code) => {
    await ready();
    mocks.saveOrderEdit.mockResolvedValue(
      code === "ORDER_EDIT_MISMATCH"
        ? { outcome: "conflict", code, message: "x", body: { code } }
        : { outcome: "invalid", code, message: "x", fields: [] },
    );
    await pressSave();
    const said = await alert();
    expect(said).toHaveTextContent(k.errors[code]);
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryByText(k.saved)).toBeNull();
  });

  it.each([
    [{ outcome: "not_found" }, k.errors.ORDER_NOT_FOUND],
    [{ outcome: "unauthorized" }, en.formErrors.unauthorized],
    [{ outcome: "forbidden" }, en.formErrors.forbidden],
  ])("answered %j: its sentence", async (answer, sentence) => {
    await ready();
    mocks.saveOrderEdit.mockResolvedValue(answer);
    await pressSave();
    expect(await alert()).toHaveTextContent(sentence);
  });

  it("no longer editable: the reason, and the form locks", async () => {
    await ready();
    refusedWith("ORDER_NOT_EDITABLE", { blockedBy: "payment" });
    await pressSave();
    expect(await alert()).toHaveTextContent(k.blocked.payment);
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    blockedSave();
  });

  it("not enough stock: the lines are marked and Save waits for a change", async () => {
    await ready();
    refusedWith("ORDER_EDIT_OUT_OF_STOCK", {
      shortages: [
        {
          productId: TEE,
          variantId: V_SMALL,
          requested: 1,
          available: 0,
          name: "Tee",
          variantTitle: "Small",
        },
      ],
    });
    await pressSave();
    expect(await alert()).toHaveTextContent(k.errors.ORDER_EDIT_OUT_OF_STOCK);
    expect(
      screen.getByText(fill(k.shortage, { requested: "1", available: "0" })),
    ).toBeInTheDocument();
    expect(quantityOf(SMALL_NAME)).toHaveAttribute("aria-invalid", "true");
    blockedSave();
    expect(why(save())).toBe(k.why.shortage);
    type(quantityOf(SMALL_NAME), "1");
    expect(screen.queryByRole("alert")).toBeNull();
    await toCollect(115_000);
  });

  it("a refused field is marked until something changes", async () => {
    await ready();
    mocks.saveOrderEdit.mockResolvedValue({
      outcome: "invalid",
      code: "VALIDATION",
      message: "x",
      fields: [{ field: "reason", message: "too long" }],
    });
    await pressSave();
    await alert();
    const reason = screen.getByLabelText(k.reason);
    expect(reason).toHaveAttribute("aria-invalid", "true");
    expect(why(reason)).toContain(k.errors.VALIDATION);
    expect(reason).toHaveFocus();
    type(reason, "x");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reason).not.toHaveAttribute("aria-invalid");
  });

  it.each([216_000, 215_000])(
    "only a price or the tax moved (to %d): the new figures are shown and Save is a new attempt",
    async (total) => {
      await ready();
      const fresh = previewOf({ lines: [{ orderItemId: SMALL, quantity: 3 }], add: [] });
      refusedWith("ORDER_EDIT_CHANGED", {
        preview: { ...fresh, after: { ...fresh.after, taxMinor: 1_000, totalMinor: total } },
      });
      await pressSave();
      expect(await alert()).toHaveTextContent(k.errors.ORDER_EDIT_CHANGED);
      await toCollect(total);
      saved();
      await pressSave();
      expect(await screen.findByText(k.saved)).toBeInTheDocument();
      expect(sent(1).expectedTotalMinor).toBe(total);
      expect(sent(1).attemptId).not.toBe(sent(0).attemptId);
    },
  );

  it.each([
    [
      "with a preview of another version",
      { preview: previewOf({ lines: [], add: [] }, { orderVersion: 4 }) },
    ],
    ["without a preview", {}],
  ])("the order moved, %s: locked until it is reloaded", async (_name, body) => {
    await ready();
    refusedWith("ORDER_EDIT_CHANGED", body);
    await pressSave();
    expect(await alert()).toHaveTextContent(k.moved);
    const reload = screen.getByRole("button", { name: k.reload });
    expect(reload).toHaveFocus();
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    blockedSave();
  });

  it.each([
    ["the network failed", () => Promise.resolve({ outcome: "error", message: "down" })],
    [
      "the API answered 500",
      () => Promise.resolve({ outcome: "error", message: "x", status: 500 }),
    ],
    ["the action threw", () => Promise.reject(new Error("gone"))],
  ])("%s: locked, and Try again sends the same request", async (_name, answer) => {
    await ready();
    type(screen.getByLabelText(k.reason), "phoned");
    mocks.saveOrderEdit.mockImplementationOnce(answer);
    await pressSave();
    expect(await alert()).toHaveTextContent(k.lost);
    expect(quantityOf(SMALL_NAME)).toBeDisabled();
    expect(screen.getByLabelText(k.reason)).toBeDisabled();
    blockedSave();
    expect(screen.getByRole("link", { name: k.viewOrder })).toHaveAttribute(
      "href",
      `/orders/${ORDER_ID}`,
    );
    const again = screen.getByRole("button", { name: k.retry });
    expect(again).toHaveFocus();
    await act(async () => {
      fireEvent.click(again);
    });
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    expect(sent(1)).toEqual(sent(0));
  });

  it("not saved (503): the draft stays; the same draft is the same attempt, a changed one is new", async () => {
    await ready();
    const unavailable = {
      outcome: "error",
      message: "x",
      status: 503,
      code: "ORDER_EDIT_UNAVAILABLE",
    };
    mocks.saveOrderEdit.mockResolvedValue(unavailable);
    await pressSave();
    expect(await alert()).toHaveTextContent(k.errors.ORDER_EDIT_UNAVAILABLE);
    expect(quantityOf(SMALL_NAME).value).toBe("3");
    expect(document.activeElement).not.toBe(document.body);
    await pressSave();
    await alert();
    expect(sent(1).attemptId).toBe(sent(0).attemptId);
    type(screen.getByLabelText(k.reason), "other words");
    expect(screen.queryByRole("alert")).toBeNull();
    await pressSave();
    await alert();
    expect(sent(2).attemptId).not.toBe(sent(0).attemptId);
    type(screen.getByLabelText(k.reason), "");
    type(quantityOf(SMALL_NAME), "4");
    await toCollect(265_000);
    await pressSave();
    await alert();
    expect(sent(3).attemptId).not.toBe(sent(2).attemptId);
  });
});

/** Longer than the preview's debounce: whatever was going to be asked has been asked. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 600)));

/** The server draws the page again under the form: the same words and facts, in new objects. */
function formUnderRereads() {
  const facts = orderEditFactsOf(order());
  if (facts === null) throw new Error("the order is not editable");
  const identity = { tenantId: "tenant-1", principalId: "staff-1" };
  const form = () => (
    <OrderEditForm
      facts={structuredClone(facts)}
      identity={identity}
      locale="en"
      t={structuredClone(en)}
    />
  );
  const view = render(form());
  return () => view.rerender(form());
}

describe("a read made again under the form", () => {
  const previews = () => mocks.previewOrderEdit.mock.calls.length;
  const nothingChanged = () =>
    mocks.previewOrderEdit.mockResolvedValue({
      outcome: "invalid",
      code: "NOTHING_CHANGED",
      message: "x",
      fields: [],
    });
  async function changed() {
    const reread = formUnderRereads();
    type(quantityOf(SMALL_NAME), "3");
    await toCollect(215_000);
    return reread;
  }

  it("before Save: nothing is previewed again", async () => {
    const reread = await changed();
    reread();
    await settle();
    expect(previews()).toBe(1);
    await toCollect(215_000);
  });

  it("after a refusal: the refusal and the summary stay", async () => {
    const reread = await changed();
    mocks.saveOrderEdit.mockResolvedValue({ outcome: "not_found" });
    await pressSave();
    expect(await alert()).toHaveTextContent(k.errors.ORDER_NOT_FOUND);
    reread();
    await settle();
    expect(previews()).toBe(1);
    expect(screen.getByRole("alert")).toHaveTextContent(k.errors.ORDER_NOT_FOUND);
    expect(screen.getByTestId("collect-after").textContent).toBe(money(215_000));
  });

  it("after a lost answer: the last summary and Try again stay", async () => {
    const reread = await changed();
    mocks.saveOrderEdit.mockResolvedValue({ outcome: "error", message: "down" });
    await pressSave();
    expect(await alert()).toHaveTextContent(k.lost);
    // it had gone through
    nothingChanged();
    reread();
    await settle();
    expect(previews()).toBe(1);
    expect(within(summary()).queryByText(k.nothing)).toBeNull();
    expect(screen.getByTestId("collect-after").textContent).toBe(money(215_000));
    expect(screen.getByRole("button", { name: k.retry })).toBeInTheDocument();
  });

  it("after a save: nothing is previewed", async () => {
    const reread = await changed();
    await pressSave();
    expect(await screen.findByText(k.saved)).toBeInTheDocument();
    answersPreview({ orderVersion: 4 });
    reread();
    await settle();
    expect(previews()).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("a preview that Save overtook", () => {
  /** Previewed at 3, then 4 and back to 3: Save is on while the form asks about 3 once more. */
  async function askingAgain(wait: boolean) {
    await ready();
    const waiting: ((answer: unknown) => void)[] = [];
    mocks.previewOrderEdit.mockImplementation(
      () => new Promise((resolve) => waiting.push(resolve)),
    );
    type(quantityOf(SMALL_NAME), "4");
    type(quantityOf(SMALL_NAME), "3");
    if (wait) await waitFor(() => expect(waiting).toHaveLength(1));
    expect(save()).not.toHaveAttribute("aria-disabled");
    return waiting;
  }
  const lostAnswer = { outcome: "error", message: "down" };
  const moved = previewOf({ lines: [], add: [] }, { orderVersion: 4 });
  const LATE: readonly (readonly [string, unknown])[] = [
    ["another version", { outcome: "ok", data: moved }],
    ["nothing changed", { outcome: "invalid", code: "NOTHING_CHANGED", message: "x", fields: [] }],
    [
      "no longer editable",
      { outcome: "conflict", code: "ORDER_NOT_EDITABLE", message: "x", body: {} },
    ],
  ];
  const untouched = () => {
    expect(screen.getByRole("alert")).toHaveTextContent(k.lost);
    expect(screen.getByRole("button", { name: k.retry })).toBeInTheDocument();
    expect(within(summary()).queryByText(k.nothing)).toBeNull();
    expect(screen.getByTestId("collect-after").textContent).toBe(money(215_000));
    expect(screen.queryByRole("button", { name: k.reload })).toBeNull();
  };

  it.each(LATE)("answers %s after the answer was lost: dropped", async (_name, answer) => {
    const waiting = await askingAgain(true);
    mocks.saveOrderEdit.mockResolvedValue(lostAnswer);
    await pressSave();
    expect(await alert()).toHaveTextContent(k.lost);
    await act(async () => waiting[0]?.(answer));
    untouched();
  });

  it.each(LATE)("answers %s while the save runs: dropped", async (_name, answer) => {
    const waiting = await askingAgain(true);
    let finish: (() => void) | undefined;
    mocks.saveOrderEdit.mockImplementation(
      () => new Promise((resolve) => (finish = () => resolve(lostAnswer))),
    );
    await pressSave();
    await act(async () => waiting[0]?.(answer));
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => finish?.());
    expect(await alert()).toHaveTextContent(k.lost);
    untouched();
  });

  it("one not sent yet is never sent", async () => {
    const waiting = await askingAgain(false);
    mocks.saveOrderEdit.mockResolvedValue(lostAnswer);
    await pressSave();
    expect(await alert()).toHaveTextContent(k.lost);
    await settle();
    expect(waiting).toHaveLength(0);
    untouched();
  });
});

describe("in Arabic", () => {
  it("reads in Arabic and saves the same way", async () => {
    mocks.locale = "ar";
    await show();
    expect(screen.getByRole("heading", { level: 1, name: ar.orderEdit.title })).toBeInTheDocument();
    type(quantityOf(SMALL_NAME, ar), "٣");
    await toCollect(215_000, ar, "ar");
    refusedWith("ORDER_EDIT_MISMATCH");
    await pressSave(ar);
    expect(await alert()).toHaveTextContent(ar.orderEdit.errors.ORDER_EDIT_MISMATCH);
    expect(screen.queryByText(/ORDER_EDIT|[0-9a-f]{8}-[0-9a-f]{4}/)).toBeNull();
  });
});
