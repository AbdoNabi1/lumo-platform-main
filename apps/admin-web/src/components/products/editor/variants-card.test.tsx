import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto, ProductVariantDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { VariantsCard } from "./variants-card";

type Action = (previous: FormState, formData: FormData) => Promise<FormState>;
const updateVariantDetailsAction = vi.fn<Action>();
const removeProductVariantAction = vi.fn<Action>();
const setVariantImageAction = vi.fn<Action>();

vi.mock("@/app/products/actions", () => ({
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
  priceAmountMinor: 1999,
  currency: "USD",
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

const product = (overrides: Partial<ProductDetailDto> = {}): ProductDetailDto => ({
  id: "p1",
  sku: "P-1",
  name: "Tee",
  slug: "tee",
  status: "draft",
  scheduledAt: null,
  brandId: null,
  categoryIds: [],
  options: [],
  seoTitle: null,
  seoDescription: null,
  description: null,
  productType: null,
  tags: [],
  mediaAssetIds: [],
  variants: [variant()],
  ...overrides,
});

const sized = product({
  options: [{ name: "Size", values: ["S", "M", "L"] }],
  variants: [
    variant({ id: "s", sku: "SKU-S", selection: { Size: "S" } }),
    variant({ id: "m", sku: "SKU-M", selection: { Size: "M" }, priceAmountMinor: 2500 }),
    variant({ id: "l", sku: "SKU-L", selection: { Size: "L" } }),
  ],
});

const level = (available: number) => ({ onHand: available, reserved: 0, available });

const stockView = (overrides: Partial<StockView> = {}): StockView => ({
  locations: [{ id: "w1", name: "Shop" }],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: { w1: { s: level(4), m: level(5), l: level(6) } },
  ...overrides,
});

/** Two active locations: Shop (w1) and Warehouse (w2), each with its own quantities. */
const twoLocations = (): StockView =>
  stockView({
    locations: [
      { id: "w1", name: "Shop" },
      { id: "w2", name: "Warehouse" },
    ],
    defaultLocationId: "w1",
    byLocation: {
      w1: { s: level(4), m: level(5), l: level(6) },
      w2: { s: level(40), m: level(50), l: level(60) },
    },
  });

function renderCard(
  p: ProductDetailDto,
  extra: {
    stock?: StockView;
    onPlanChange?: (summary: { adds: number; removes: number }) => void;
    errors?: Record<string, string>;
  } = {},
) {
  const onPlanChange = extra.onPlanChange ?? vi.fn();
  return {
    onPlanChange,
    ...render(
      <VariantsCard
        product={p}
        stock={extra.stock ?? stockView()}
        t={en}
        locale="en"
        onPlanChange={onPlanChange}
        weightUnit="kg"
        errors={extra.errors ?? {}}
      />,
    ),
  };
}

const rowsOf = () => within(screen.getByRole("table")).getAllByRole("row").slice(1);
const field = (container: HTMLElement, name: string) =>
  container.querySelector<HTMLInputElement>(`input[name="${name}"]`);

beforeEach(() => {
  updateVariantDetailsAction.mockReset().mockResolvedValue({ status: "success" });
  removeProductVariantAction.mockReset().mockResolvedValue({ status: "success" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("VariantsCard", () => {
  it("shows only the options editor for a product with no options", () => {
    const { container } = renderCard(product());

    expect(screen.getByRole("button", { name: t.addOptions })).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(field(container, "optionsPresent")).toHaveValue("1");
    expect(field(container, "optionsPresent")).toHaveAttribute("form", "product-editor");
  });

  it("builds the table live as options are typed: existing price kept, new rows marked New", () => {
    const { container } = renderCard(product());
    fireEvent.click(screen.getByRole("button", { name: t.addOptions }));
    fireEvent.click(screen.getByRole("button", { name: t.createCustomOption }));
    fireEvent.change(screen.getByLabelText(t.optionName), { target: { value: "Size" } });
    fireEvent.change(screen.getAllByLabelText(t.optionValue)[0]!, { target: { value: "S" } });
    fireEvent.change(screen.getAllByLabelText(t.optionValue)[1]!, { target: { value: "M" } });

    const rows = rowsOf();
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText("S")).toBeInTheDocument();
    expect(within(rows[1]!).getByText("M")).toBeInTheDocument();
    // S is the existing variant; M copies its price and is flagged New.
    expect(field(container, "row-0-price")).toHaveValue("19.99");
    expect(field(container, "row-1-price")).toHaveValue("19.99");
    expect(within(rows[0]!).queryByText(t.newVariant)).not.toBeInTheDocument();
    expect(within(rows[1]!).getByText(t.newVariant)).toBeInTheDocument();
  });

  it("joins every row field to the page form, with a hidden key per row", () => {
    const { container } = renderCard(sized);

    for (const row of [0, 1, 2]) {
      expect(field(container, `row-${row}-key`)).toHaveAttribute("type", "hidden");
      expect(field(container, `row-${row}-key`)).toHaveAttribute("form", "product-editor");
      expect(field(container, `row-${row}-price`)).toHaveAttribute("form", "product-editor");
      expect(field(container, `row-${row}-available`)).toHaveAttribute("form", "product-editor");
    }
    expect(field(container, "row-1-key")).toHaveValue("Size=M");
    expect(field(container, "row-1-price")).toHaveValue("25.00");
    expect(field(container, "row-1-available")).toHaveValue("5");
  });

  it("offers no quantity for an untracked variant", () => {
    const { container } = renderCard(
      product({
        options: [{ name: "Size", values: ["S", "M"] }],
        variants: [
          variant({ id: "s", selection: { Size: "S" }, tracksInventory: false }),
          variant({ id: "m", sku: "SKU-M", selection: { Size: "M" } }),
        ],
      }),
    );

    expect(field(container, "row-0-available")).toBeNull();
    expect(within(rowsOf()[0]!).getByText(t.notTracked)).toBeInTheDocument();
    expect(field(container, "row-1-available")).not.toBeNull();
  });

  it("with two locations, a location select lists both names and starts on the default one", () => {
    const { container } = renderCard(sized, { stock: twoLocations() });

    const select = screen.getByLabelText(t.location);
    expect(
      within(select)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["Shop", "Warehouse"]);
    expect(select).toHaveValue("w1");
    expect(field(container, "row-0-available")).toHaveValue("4");
    expect(field(container, "stockLocationId")).toHaveValue("w1");
    expect(field(container, "stockLocationId")).toHaveAttribute("form", "product-editor");
  });

  it("changing the location switches the Available column and the posted stockLocationId", () => {
    const { container } = renderCard(sized, { stock: twoLocations() });

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w2" } });

    expect(field(container, "row-0-available")).toHaveValue("40");
    expect(field(container, "row-1-available")).toHaveValue("50");
    expect(field(container, "stockLocationId")).toHaveValue("w2");
  });

  it("keeps a quantity typed for one location while another is shown", () => {
    const { container } = renderCard(sized, { stock: twoLocations() });
    fireEvent.change(field(container, "row-0-available")!, { target: { value: "9" } });

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w2" } });
    expect(field(container, "row-0-available")).toHaveValue("40");
    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w1" } });

    expect(field(container, "row-0-available")).toHaveValue("9");
  });

  it("with one location, shows no select but still posts its stockLocationId", () => {
    const { container } = renderCard(sized);

    expect(screen.queryByLabelText(t.location)).not.toBeInTheDocument();
    expect(field(container, "stockLocationId")).toHaveValue("w1");
    expect(field(container, "row-0-available")).toHaveValue("4");
  });

  it("with no location yet, posts no stockLocationId and the quantities start blank", () => {
    const { container } = renderCard(sized, {
      stock: stockView({ locations: [], defaultLocationId: null, byLocation: {} }),
    });

    expect(screen.queryByLabelText(t.location)).not.toBeInTheDocument();
    expect(field(container, "stockLocationId")).toBeNull();
    expect(field(container, "row-0-available")).toHaveValue("0");
  });

  it("shows read-only dashes, not zeros, when stock could not be loaded", () => {
    const { container } = renderCard(sized, {
      stock: stockView({
        readOnlyReason: "unavailable",
        byLocation: {},
        locations: [],
        defaultLocationId: null,
      }),
    });

    expect(field(container, "row-0-available")).toBeNull();
    expect(within(rowsOf()[0]!).getByText("—")).toBeInTheDocument();
    expect(screen.getByText(t.stockUnavailable)).toBeInTheDocument();
  });

  it("reports the variants a removed value takes away, for the Save confirmation", () => {
    const { onPlanChange } = renderCard(sized);
    expect(onPlanChange).toHaveBeenLastCalledWith({ adds: 0, removes: 0 });

    // The option's own Edit comes before the table's.
    fireEvent.click(screen.getAllByRole("button", { name: t.edit })[0]!);
    fireEvent.click(screen.getByRole("button", { name: t.removeValue.replace("{value}", "M") }));

    expect(onPlanChange).toHaveBeenLastCalledWith({ adds: 0, removes: 1 });
    expect(rowsOf()).toHaveLength(2);
  });

  it("keeps a typed price when other rows appear", () => {
    const { container } = renderCard(sized);
    fireEvent.change(field(container, "row-0-price")!, { target: { value: "30" } });

    fireEvent.click(screen.getAllByRole("button", { name: t.edit })[0]!);
    const inputs = screen.getAllByLabelText(t.optionValue);
    fireEvent.change(inputs[inputs.length - 1]!, { target: { value: "XL" } });

    expect(rowsOf()).toHaveLength(4);
    expect(field(container, "row-0-key")).toHaveValue("Size=S");
    expect(field(container, "row-0-price")).toHaveValue("30");
    expect(field(container, "row-3-key")).toHaveValue("Size=XL");
  });

  it("explains an invalid option set", () => {
    renderCard(sized);
    fireEvent.click(screen.getAllByRole("button", { name: t.edit })[0]!);
    const inputs = screen.getAllByLabelText(t.optionValue);
    fireEvent.change(inputs[inputs.length - 1]!, { target: { value: "S" } });
    expect(screen.getByRole("note")).toHaveTextContent(t.invalidOptions);
  });

  it("does not complain while a new option has a name but no value yet", () => {
    renderCard(product());
    fireEvent.click(screen.getByRole("button", { name: t.addOptions }));
    fireEvent.click(screen.getByRole("button", { name: t.createCustomOption }));
    fireEvent.change(screen.getByLabelText(t.optionName), { target: { value: "Size" } });

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("marks the price and quantity the server rejected", () => {
    const { container } = renderCard(sized, {
      errors: { "row-0-price": "Enter a valid price", "row-1-available": "Whole number" },
    });

    expect(screen.getByText("Enter a valid price")).toBeInTheDocument();
    expect(field(container, "row-0-price")).toHaveAttribute("aria-invalid", "true");
    expect(field(container, "row-1-available")).toHaveAttribute("aria-invalid", "true");
  });

  it("offers Edit only for existing rows, and edits one in a dialog with the inventory switches", async () => {
    renderCard(
      product({
        options: [{ name: "Size", values: ["S"] }],
        variants: [variant({ selection: { Size: "S" } })],
      }),
    );
    fireEvent.click(screen.getAllByRole("button", { name: t.edit })[0]!);
    fireEvent.change(screen.getAllByLabelText(t.optionValue)[1]!, { target: { value: "M" } });

    const rows = rowsOf();
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole("button", { name: t.edit })).toBeInTheDocument();
    expect(within(rows[1]!).queryByRole("button", { name: t.edit })).not.toBeInTheDocument();

    fireEvent.click(within(rows[0]!).getByRole("button", { name: t.edit }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("switch", { name: t.inventoryTracked })).toBeChecked();
    fireEvent.click(
      within(dialog).getByRole("button", { name: (name) => name.startsWith(t.sellWhenOutOfStock) }),
    );
    expect(within(dialog).getByRole("switch", { name: t.sellWhenOutOfStock })).not.toBeChecked();

    fireEvent.click(within(dialog).getByRole("switch", { name: t.sellWhenOutOfStock }));
    fireEvent.click(
      within(dialog).getByRole("button", { name: (name) => name.startsWith(t.barcode) }),
    );
    fireEvent.change(within(dialog).getByLabelText(t.barcode), { target: { value: "999" } });
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));

    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    const formData = updateVariantDetailsAction.mock.calls[0]![1];
    expect(formData.get("productId")).toBe("p1");
    expect(formData.get("variantId")).toBe("v1");
    expect(formData.get("barcode")).toBe("999");
    expect(formData.get("requiresShipping")).toBe("on");
    expect(formData.get("taxable")).toBe("on");
    expect(formData.get("tracksInventory")).toBe("on");
    expect(formData.get("continueSelling")).toBe("on");
    // Every other field the dialog posted before still goes out, closed chips included.
    for (const name of ["price", "compareAtPrice", "costPerItem", "sku", "weight", "weightUnit"]) {
      expect(formData.has(name)).toBe(true);
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument(), {
      timeout: 5000,
    });
  });

  it("opens the cost chip in the dialog when the variant has a cost, and the price field is a money input", async () => {
    renderCard(
      product({
        options: [{ name: "Size", values: ["S"] }],
        variants: [variant({ selection: { Size: "S" }, costAmountMinor: 700 })],
      }),
    );
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: t.edit }));

    const dialog = await screen.findByRole("dialog");
    const cost = within(dialog).getByRole("button", {
      name: (name) => name.startsWith(t.costPerItem),
    });
    expect(cost).toHaveAttribute("aria-expanded", "true");
    expect(cost).toHaveTextContent("· $7.00");
    expect(within(dialog).getByLabelText(t.costPerItem)).toHaveValue("7.00");
    expect(within(dialog).getByLabelText(t.price)).toHaveAttribute("name", "price");
    // Price, compare-at and cost are each a money input with the currency symbol as a prefix.
    expect(within(dialog).getAllByText("$")).toHaveLength(3);
  });

  it("switches the dialog off physical with the physical-product switch, and posts nothing for it", async () => {
    renderCard(
      product({
        options: [{ name: "Size", values: ["S"] }],
        variants: [variant({ selection: { Size: "S" } })],
      }),
    );
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: t.edit }));
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("switch", { name: t.physicalProduct }));
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));

    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(updateVariantDetailsAction.mock.calls[0]![1].get("requiresShipping")).toBeNull();
  });

  it("offers Remove in the dialog only when the product has more than one variant", async () => {
    const single = product({
      options: [{ name: "Size", values: ["S"] }],
      variants: [variant({ selection: { Size: "S" } })],
    });
    const { unmount } = renderCard(single);
    fireEvent.click(within(screen.getByRole("table")).getByRole("button", { name: t.edit }));
    const alone = await screen.findByRole("dialog");
    expect(
      within(alone).queryByRole("button", { name: en.productVariantsForm.remove }),
    ).not.toBeInTheDocument();
    unmount();

    renderCard(sized);
    fireEvent.click(within(rowsOf()[0]!).getByRole("button", { name: t.edit }));
    const several = await screen.findByRole("dialog");
    expect(
      within(several).getByRole("button", { name: en.productVariantsForm.remove }),
    ).toBeInTheDocument();
  });
});

describe("VariantsCard — the variant image (Plan 2C-3)", () => {
  const picture = (id: string) => ({
    id,
    url: `https://cdn.example.test/${id}.webp`,
    alt: null,
    width: 10,
    height: 10,
  });

  it("puts the Image picker in the variant dialog when the product has pictures, with the variant's own checked", async () => {
    renderCard(
      product({
        options: [{ name: "Size", values: ["S"] }],
        media: [picture("a"), picture("b")],
        variants: [variant({ selection: { Size: "S" }, imageId: "b" })],
      }),
    );
    fireEvent.click(within(rowsOf()[0]!).getByRole("button", { name: t.edit }));

    const dialog = await screen.findByRole("dialog");
    const group = within(dialog).getByRole("radiogroup", { name: en.productMedia.variantImage });
    expect(within(group).getAllByRole("radio")).toHaveLength(3);
    expect(within(group).getAllByRole("radio", { name: "Tee" })).toHaveLength(2);
    expect(
      within(group)
        .getAllByRole("radio")
        .filter((r) => r.getAttribute("aria-checked") === "true"),
    ).toHaveLength(1);
  });

  it("leaves the picker out for a product with no pictures", async () => {
    renderCard(
      product({
        options: [{ name: "Size", values: ["S"] }],
        variants: [variant({ selection: { Size: "S" } })],
      }),
    );
    fireEvent.click(within(rowsOf()[0]!).getByRole("button", { name: t.edit }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radiogroup")).not.toBeInTheDocument();
  });
});

describe("VariantsCard quantity digits (A1.3)", () => {
  it("renders the Available column as a numeric-keypad text input", () => {
    expect.hasAssertions();
    const { container } = renderCard(sized);

    expect(field(container, "row-0-available")).toHaveAttribute("type", "text");
    expect(field(container, "row-0-available")).toHaveAttribute("inputmode", "numeric");
  });

  it.each([
    ["Arabic-Indic", "٥"],
    ["Eastern Arabic-Indic", "۵"],
  ])("normalizes a typed or pasted %s digit before it is posted", (_name, typed) => {
    expect.hasAssertions();
    const { container } = renderCard(sized);

    fireEvent.change(field(container, "row-0-available")!, { target: { value: typed } });

    expect(field(container, "row-0-available")).toHaveValue("5");
  });
});

describe("VariantsCard stock columns (wave 3a-2 T6)", () => {
  it("shows Committed and On hand read-only beside the Available input, per variant", () => {
    expect.hasAssertions();
    const { container } = renderCard(sized, {
      stock: stockView({
        byLocation: {
          w1: {
            s: { onHand: 9, reserved: 2, available: 7 },
            m: { onHand: 5, reserved: 0, available: 5 },
            l: { onHand: 14, reserved: 8, available: 6 },
          },
        },
      }),
    });
    const headers = within(screen.getByRole("table"))
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
    expect(headers).toContain(en.productEditor.committed);
    expect(headers).toContain(en.productEditor.onHand);

    const [first, , third] = rowsOf();
    expect(within(first!).getByText("9")).toBeInTheDocument();
    expect(within(first!).getByText("2")).toBeInTheDocument();
    expect(within(third!).getByText("14")).toBeInTheDocument();
    expect(within(third!).getByText("8")).toBeInTheDocument();
    // the only quantity inputs are the Available ones
    expect(container.querySelectorAll("input[name$='-available']")).toHaveLength(3);
    expect(screen.getByText(en.productEditor.stockHint)).toBeInTheDocument();
  });
});
