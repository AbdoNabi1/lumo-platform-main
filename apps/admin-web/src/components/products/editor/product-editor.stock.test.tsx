import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState, StockLineResult } from "@/lib/api/mutation";
import type { ProductDetailDto, ProductVariantDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { ProductEditor } from "./product-editor";

/**
 * The editor's stock quantities across a Save (wave 3a-1): only what was touched is posted, a
 * save says it saved, a refused quantity stays typed with its error on its own input, and the
 * state follows the server without a remount.
 */

type Action = (previous: FormState, formData: FormData) => Promise<FormState>;
const saveProductAction = vi.fn<Action>();
const createProductAction = vi.fn<Action>();
const duplicateProductAction = vi.fn<Action>();
const updateVariantDetailsAction = vi.fn<Action>();
const removeProductVariantAction = vi.fn<Action>();
const setVariantImageAction = vi.fn<Action>();

vi.mock("@/app/products/actions", () => ({
  saveProductAction: (previous: FormState, formData: FormData) =>
    saveProductAction(previous, formData),
  createProductAction: (previous: FormState, formData: FormData) =>
    createProductAction(previous, formData),
  duplicateProductAction: (previous: FormState, formData: FormData) =>
    duplicateProductAction(previous, formData),
  updateVariantDetailsAction: (previous: FormState, formData: FormData) =>
    updateVariantDetailsAction(previous, formData),
  removeProductVariantAction: (previous: FormState, formData: FormData) =>
    removeProductVariantAction(previous, formData),
  setVariantImageAction: (previous: FormState, formData: FormData) =>
    setVariantImageAction(previous, formData),
}));

const t = en.productEditor;

const variant = (overrides: Partial<ProductVariantDto> = {}): ProductVariantDto => ({
  id: "v1",
  sku: "SKU-1",
  priceAmountMinor: 15050,
  currency: "EGP",
  selection: null,
  compareAtAmountMinor: null,
  costAmountMinor: null,
  barcode: null,
  weightGrams: null,
  requiresShipping: true,
  taxable: true,
  tracksInventory: true,
  inventoryPolicy: "deny",
  ...overrides,
});

const single: ProductDetailDto = {
  id: "p1",
  sku: "P-ABC123",
  name: "Plush Bear",
  slug: "plush-bear",
  status: "draft",
  scheduledAt: null,
  brandId: null,
  categoryIds: [],
  options: [],
  seoTitle: null,
  seoDescription: null,
  description: "Soft and cuddly",
  productType: null,
  tags: [],
  mediaAssetIds: [],
  variants: [variant()],
};

const sizes = (values: readonly string[], overrides: Partial<ProductVariantDto> = {}) =>
  ({
    ...single,
    options: [{ name: "Size", values: [...values] }],
    variants: values.map((value, index) =>
      variant({
        id: `v${index + 1}`,
        sku: `SKU-${value}`,
        selection: { Size: value },
        ...overrides,
      }),
    ),
  }) satisfies ProductDetailDto;

/** S is v1, M is v2, whatever order the options list them in. */
const multi = sizes(["S", "M"]);
const multiReordered: ProductDetailDto = {
  ...multi,
  options: [{ name: "Size", values: ["M", "S"] }],
};

const level = (available: number) => ({ onHand: available, reserved: 0, available });

const stockOf = (v1: number, v2?: number): StockView => ({
  locations: [{ id: "w1", name: "Shop" }],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: { w1: { v1: level(v1), ...(v2 === undefined ? {} : { v2: level(v2) }) } },
});

const twoLocations: StockView = {
  locations: [
    { id: "w1", name: "Shop" },
    { id: "w2", name: "Warehouse" },
  ],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: {
    w1: { v1: level(5), v2: level(6) },
    w2: { v1: level(50), v2: level(60) },
  },
};

const noLocation: StockView = {
  locations: [],
  defaultLocationId: null,
  readOnlyReason: null,
  byLocation: {},
};

type EditorProps = Parameters<typeof ProductEditor>[0];

const baseProps = {
  brands: [],
  categories: [],
  defaultCurrency: "EGP",
  weightUnit: "kg" as const,
  t: en,
  locale: "en",
  storefrontUrl: null,
  slots: {},
} as const;

function renderEditor(
  product: ProductDetailDto,
  stock: StockView,
  mode: "edit" | "create" = "edit",
) {
  const props = (p: ProductDetailDto | null, s: StockView): EditorProps => ({
    ...baseProps,
    mode,
    product: p,
    stock: s,
  });
  const view = render(<ProductEditor {...props(mode === "edit" ? product : null, stock)} />);
  return {
    ...view,
    /** The server refreshed the page: same editor, new props. */
    refresh: (p: ProductDetailDto, s: StockView) =>
      view.rerender(<ProductEditor {...props(mode === "edit" ? p : null, s)} />),
  };
}

const save = () => screen.getByRole("button", { name: t.save });
const rename = (name: string) =>
  fireEvent.change(screen.getByLabelText(t.title), { target: { value: name } });
const lastPosted = () => saveProductAction.mock.calls.at(-1)![1];
const quantityNames = (data: FormData) =>
  Array.from(data.keys()).filter((name) => /^(available(-.+)?|row-\d+-available)$/.test(name));
/** The Edit button of one variant's row (the options editor has an Edit button of its own). */
const editButton = (variantId: string) =>
  document.querySelector<HTMLButtonElement>(`[data-edit-variant="${variantId}"]`)!;
const rowInput = (title: string) => screen.getByLabelText(`${t.available}: ${title}`);

const savedLine = (overrides: Partial<StockLineResult> = {}): StockLineResult => ({
  field: "available-w1",
  variantId: "v1",
  rowKey: null,
  locationId: "w1",
  value: 5,
  outcome: "saved",
  available: 5,
  ...overrides,
});

beforeEach(() => {
  for (const action of [
    saveProductAction,
    createProductAction,
    duplicateProductAction,
    updateVariantDetailsAction,
    removeProductVariantAction,
    setVariantImageAction,
  ]) {
    action.mockReset().mockResolvedValue({ status: "success" });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ProductEditor saved status (T4)", () => {
  it("says Saved after a successful save, and stops saying it with the next edit", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(5));
    expect(screen.getByRole("status")).toHaveTextContent("");

    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    rename("Plush Bear XXL");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(""));
  });

  it("does not say Saved after a refused save", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({ status: "error", message: "No.", fieldErrors: {} });
    renderEditor(single, stockOf(5));

    rename("Plush Bear XL");
    fireEvent.click(save());

    expect(await screen.findByRole("alert", {}, { timeout: 5000 })).toHaveTextContent("No.");
    expect(screen.getByRole("status")).toHaveTextContent("");
  });
});

describe("ProductEditor posts only the quantities that were touched (R14)", () => {
  it("a typed single quantity is posted with tracking (T1)", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(0));

    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "5" } });
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(lastPosted().get("available-w1")).toBe("5");
    expect(lastPosted().get("tracksInventory")).toBe("on");
  });

  it("Arabic-Indic digits typed are shown and posted as ASCII", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(0));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "٥" } });
    expect(input).toHaveValue("5");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(lastPosted().get("available-w1")).toBe("5");
  });

  it("single: loaded at 5, the server moves to 9, a title-only save posts no quantity", async () => {
    expect.hasAssertions();
    const view = renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);
    expect(input).toHaveValue("5");

    view.refresh(single, stockOf(9));
    // Untouched, so it follows the server instead of holding the number it was loaded with.
    expect(input).toHaveValue("9");
    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    expect(lastPosted().get("title")).toBe("Plush Bear XL");
  });

  it("rows: loaded at 5, the server moves to 9, a title-only save posts no quantity", async () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    expect(rowInput("S")).toHaveValue("5");

    view.refresh(multi, stockOf(9, 6));
    expect(rowInput("S")).toHaveValue("9");
    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    // Everything that is not a quantity still goes: keys, prices, the chosen location.
    expect(lastPosted().get("row-0-key")).toBe("Size=S");
    expect(lastPosted().get("row-1-key")).toBe("Size=M");
    expect(lastPosted().get("row-0-price")).toBe("150.50");
    expect(lastPosted().get("stockLocationId")).toBe("w1");
  });

  it("rows: touching one quantity posts exactly that one", async () => {
    expect.hasAssertions();
    renderEditor(multi, stockOf(5, 6));

    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["row-0-available"]);
    expect(lastPosted().get("row-0-available")).toBe("7");
  });

  it("typing a quantity back to where it started untouches it", async () => {
    expect.hasAssertions();
    renderEditor(multi, stockOf(5, 6));

    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.change(rowInput("S"), { target: { value: "5" } });
    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
  });

  it("changing the location posts no other location's quantity, and each keeps its own draft", async () => {
    expect.hasAssertions();
    renderEditor(multi, twoLocations);
    fireEvent.change(rowInput("S"), { target: { value: "7" } });

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w2" } });
    expect(rowInput("S")).toHaveValue("50");
    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    expect(lastPosted().get("stockLocationId")).toBe("w2");

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w1" } });
    expect(rowInput("S")).toHaveValue("7");
  });

  it("a touched row keeps its own target when the options are reordered", async () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    fireEvent.change(rowInput("M"), { target: { value: "8" } });

    view.refresh(multiReordered, stockOf(5, 6));
    expect(rowInput("M")).toHaveValue("8");
    expect(rowInput("M")).toHaveAttribute("name", "row-0-available");
    // A refresh starts the page's change tracking over; the next edit turns Save on again.
    rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["row-0-available"]);
    expect(lastPosted().get("row-0-key")).toBe("Size=M");
    expect(lastPosted().get("row-0-available")).toBe("8");
  });

  it("create mode posts the opening quantity as typed and leaves a blank one alone", async () => {
    expect.hasAssertions();
    renderEditor(single, noLocation, "create");

    fireEvent.change(screen.getByLabelText(t.title), { target: { value: "New thing" } });
    fireEvent.change(screen.getByLabelText(t.price), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: t.create }));
    await waitFor(() => expect(createProductAction).toHaveBeenCalledTimes(1));
    expect(createProductAction.mock.calls[0]![1].get("available")).toBe("");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    fireEvent.change(screen.getByLabelText(t.quantity), { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: t.create }));
    await waitFor(() => expect(createProductAction).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(createProductAction.mock.calls[1]![1].get("available")).toBe("4");
  });
});

describe("ProductEditor quantity results across a refresh", () => {
  it("a refused quantity stays typed, shows its error on the input and takes focus; a saved one follows the server", async () => {
    expect.hasAssertions();
    const refused: StockLineResult = {
      field: "row-0-available",
      variantId: "v1",
      rowKey: "Size=S",
      locationId: "w1",
      value: 7,
      outcome: "refused",
    };
    saveProductAction.mockResolvedValue({
      status: "error",
      message: `${t.partiallySaved} ${t.stockSaveFailed}`,
      fieldErrors: { "row-0-available": t.stockSaveFailed },
      stock: [
        refused,
        savedLine({
          field: "row-1-available",
          variantId: "v2",
          rowKey: "Size=M",
          value: 9,
          available: 9,
        }),
      ],
    });
    const view = renderEditor(multi, stockOf(5, 6));
    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.change(rowInput("M"), { target: { value: "9" } });

    fireEvent.click(save());

    await waitFor(() => expect(rowInput("S")).toHaveFocus(), { timeout: 5000 });
    expect(rowInput("S")).toHaveValue("7");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed)).toBeInTheDocument();
    // The write that went through is settled; the other row has no error.
    expect(rowInput("M")).not.toHaveAttribute("aria-invalid");

    // The page refreshes with what the server holds now: the saved row follows it, the refused
    // one keeps what was typed and its message.
    view.refresh(multi, stockOf(5, 9));
    expect(rowInput("M")).toHaveValue("9");
    expect(rowInput("S")).toHaveValue("7");
    expect(screen.getByText(t.stockSaveFailed)).toBeInTheDocument();
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
  });

  it("the refused single quantity keeps its draft and focus", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "error",
      message: t.stockSaveFailed,
      fieldErrors: { "available-w1": t.stockSaveFailed },
      stock: [savedLine({ value: 12, outcome: "refused" })],
    });
    renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.click(save());

    await waitFor(() => expect(input).toHaveFocus(), { timeout: 5000 });
    expect(input).toHaveValue("12");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(within(input.parentElement!).getByText(t.stockSaveFailed)).toBeInTheDocument();
  });

  it("a saved quantity stops being a draft: it follows the server afterwards (T5)", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({ status: "success", stock: [savedLine()] });
    const view = renderEditor(single, stockOf(2));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    // Stock moved again elsewhere: nothing typed is left over to hold the page at 5.
    view.refresh(single, stockOf(3));
    expect(input).toHaveValue("3");
  });

  it("shows the quantity of the location a save registered, not a blank input (T6)", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "success",
      stock: [savedLine({ field: "available", locationId: "w9", value: 4, available: 4 })],
    });
    const view = renderEditor(single, noLocation);
    const lone = screen.getByLabelText(t.quantity);
    expect(lone).toHaveAttribute("name", "available");
    expect(lone).toHaveValue("0");

    fireEvent.change(lone, { target: { value: "4" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    view.refresh(single, {
      locations: [{ id: "w9", name: t.shopLocation }],
      defaultLocationId: "w9",
      readOnlyReason: null,
      byLocation: { w9: { v1: level(4) } },
    });
    const registered = screen.getByLabelText(`${t.quantity}: ${t.shopLocation}`);
    expect(registered).toHaveAttribute("name", "available-w9");
    expect(registered).toHaveValue("4");
  });

  it("keeps a lone quantity that was refused after its location was registered", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "error",
      message: t.stockSaveFailed,
      fieldErrors: { available: t.stockSaveFailed },
      stock: [savedLine({ field: "available", locationId: "w9", value: 4, outcome: "refused" })],
    });
    const view = renderEditor(single, noLocation);
    fireEvent.change(screen.getByLabelText(t.quantity), { target: { value: "4" } });
    fireEvent.click(save());
    await screen.findByRole("alert", {}, { timeout: 5000 });

    view.refresh(single, {
      locations: [{ id: "w9", name: t.shopLocation }],
      defaultLocationId: "w9",
      readOnlyReason: null,
      byLocation: {},
    });

    const registered = screen.getByLabelText(`${t.quantity}: ${t.shopLocation}`);
    expect(registered).toHaveValue("4");
    expect(registered).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(registered).toHaveFocus());
  });

  it("does not remount the variants table when only stock changes", () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    const table = screen.getByRole("table");
    const input = rowInput("S");

    view.refresh(multi, stockOf(8, 6));

    expect(screen.getByRole("table")).toBe(table);
    expect(rowInput("S")).toBe(input);
    expect(input).toHaveValue("8");
  });
});

describe("ProductEditor tracking off with a typed quantity (T7)", () => {
  it("warns that the typed quantity won't be saved, and only while it is typed", () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    expect(screen.queryByText(t.stockNotTrackedWarning)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    expect(screen.getByText(t.stockNotTrackedWarning)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "5" } });
    expect(screen.queryByText(t.stockNotTrackedWarning)).not.toBeInTheDocument();
  });
});

describe("VariantDialog tracking turned on (R16)", () => {
  const untracked = sizes(["S", "M"], { tracksInventory: false });
  const tracked = sizes(["S", "M"]);

  async function openDialogOfS() {
    fireEvent.click(editButton("v1"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: t.inventoryTracked }));
    return dialog;
  }

  it("saves the attributes only, then points at the row's real quantity input", async () => {
    expect.hasAssertions();
    const view = renderEditor(untracked, stockOf(0, 0));
    expect(screen.queryByLabelText(`${t.available}: S`)).not.toBeInTheDocument();

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(updateVariantDetailsAction.mock.calls[0]![1].get("tracksInventory")).toBe("on");
    expect(quantityNames(updateVariantDetailsAction.mock.calls[0]![1])).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Nothing says a quantity can be entered until the page shows the variant as tracked.
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();

    view.refresh(tracked, stockOf(0, 0));

    const input = await screen.findByLabelText(`${t.available}: S`);
    expect(input).toHaveAttribute("name", "row-0-available");
    expect(input).toHaveValue("0");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByText(t.trackingOnQuantityHint)).toBeInTheDocument();
    // The dialog changed attributes only: no stock write and no page save.
    expect(saveProductAction).not.toHaveBeenCalled();
  });

  it("keeps the dialog and the switch after a refused save, claims nothing, and resubmits tracking", async () => {
    expect.hasAssertions();
    updateVariantDetailsAction.mockResolvedValueOnce({
      status: "error",
      message: "Not now.",
      fieldErrors: {},
    });
    const view = renderEditor(untracked, stockOf(0, 0));

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not now.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByRole("switch", { name: t.inventoryTracked })).toBeChecked();
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(2));
    expect(updateVariantDetailsAction.mock.calls[1]![1].get("tracksInventory")).toBe("on");

    view.refresh(tracked, stockOf(0, 0));
    await waitFor(() => expect(screen.getByLabelText(`${t.available}: S`)).toHaveFocus());
  });

  it("says the stock could not be read, and rests focus on the row's Edit button", async () => {
    expect.hasAssertions();
    const unreadable: StockView = {
      locations: [],
      defaultLocationId: null,
      readOnlyReason: "unavailable",
      byLocation: {},
    };
    const view = renderEditor(untracked, unreadable);

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    view.refresh(tracked, unreadable);

    await waitFor(() => expect(editButton("v1")).toHaveFocus());
    // The table's own note and the page's hint both say it.
    expect(screen.getAllByText(t.stockUnavailable).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();
  });

  it("submits the dialog through a prevented submit, not a native form action", async () => {
    expect.hasAssertions();
    renderEditor(untracked, stockOf(0, 0));
    const dialog = await openDialogOfS();
    const form = dialog.querySelector("form")!;

    // React handles the event at its root, so the document sees it after the handler ran.
    let prevented = false;
    const watch = (event: Event) => {
      prevented = event.defaultPrevented;
    };
    document.addEventListener("submit", watch);
    await act(async () => {
      fireEvent.submit(form);
    });
    document.removeEventListener("submit", watch);

    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(prevented).toBe(true);
  });
});
