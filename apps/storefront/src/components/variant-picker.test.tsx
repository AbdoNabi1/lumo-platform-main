import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readCartCount } from "@/lib/cart-count";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import type { ProductSummary } from "@/lib/runtime-api";
import { VariantPicker } from "./variant-picker";

const addToCart =
  vi.fn<
    (
      productId: string,
      quantity: number,
      variantId: string | undefined,
      sellableWhenOutOfStock?: boolean,
    ) => Promise<CartActionResult>
  >();
vi.mock("@/app/(store)/cart/actions", () => ({
  addToCart: (
    productId: string,
    quantity: number,
    variantId: string | undefined,
    sellableWhenOutOfStock?: boolean,
  ) =>
    sellableWhenOutOfStock === undefined
      ? addToCart(productId, quantity, variantId)
      : addToCart(productId, quantity, variantId, sellableWhenOutOfStock),
}));

beforeEach(() => {
  addToCart.mockReset();
  addToCart.mockResolvedValue({ ok: true });
});

function shirt(overrides: Partial<ProductSummary> = {}): ProductSummary {
  return {
    id: "prod-shirt",
    sku: "SHIRT",
    name: "Shirt",
    slug: "shirt",
    status: "published",
    description: null,
    productType: null,
    tags: [],
    options: [{ name: "Size", values: ["S", "L"] }],
    variants: [
      {
        id: "v-s",
        sku: "SHIRT-S",
        priceAmountMinor: 10000,
        currency: "USD",
        selection: { Size: "S" },
        title: "S",
        compareAtAmountMinor: 14000,
        sellableWhenOutOfStock: false,
      },
      {
        id: "v-l",
        sku: "SHIRT-L",
        priceAmountMinor: 12000,
        currency: "USD",
        selection: { Size: "L" },
        title: "L",
        compareAtAmountMinor: null,
        sellableWhenOutOfStock: false,
      },
    ],
    ...overrides,
  };
}

describe("VariantPicker", () => {
  it("shows only the selected variant stock, including a sold-out button and low-stock recovery", async () => {
    render(
      <VariantPicker
        product={shirt()}
        availabilityByVariant={{ "v-s": 0, "v-l": 3 }}
        t={en}
        locale="en"
      />,
    );
    const soldOut = screen.getByRole("button", { name: "Sold out" });
    expect(soldOut).toBeDisabled();
    fireEvent.click(soldOut);
    expect(addToCart).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });
    expect(screen.getByText("Low stock: 3 left")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-shirt", 1, "v-l"));
  });

  it.each([
    [1, "Low stock: 1 left"],
    [10, "Low stock: 10 left"],
    [11, null],
  ] as const)("shows the threshold at %i", (count, text) => {
    render(
      <VariantPicker
        product={shirt()}
        availabilityByVariant={{ "v-s": count }}
        t={en}
        locale="en"
      />,
    );
    if (text !== null) expect(screen.getByText(text)).toBeInTheDocument();
    else expect(screen.queryByText(/Low stock/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.product.addToCart })).toBeEnabled();
  });

  it("formats low stock in Arabic", () => {
    render(
      <VariantPicker product={shirt()} availabilityByVariant={{ "v-s": 10 }} t={ar} locale="ar" />,
    );
    expect(screen.getByText(`المتبقي ${formatNumber("ar", 10)} بس`)).toBeInTheDocument();
  });

  it("does not show a late refusal after selection changes", async () => {
    let resolve!: (result: CartActionResult) => void;
    addToCart.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });
    resolve({ ok: false, reason: "limit", message: "Only 3 available", available: 3, inCart: 1 });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: en.product.addToCart })).toBeEnabled(),
    );
    expect(screen.queryByText(/You can only add/)).not.toBeInTheDocument();
  });

  it("keeps a successful add count even when the selection changes before it resolves", async () => {
    document.cookie = "morbeh_cart_count=1; Path=/";
    let resolve!: (result: CartActionResult) => void;
    addToCart.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });
    resolve({ ok: true, cartCount: 7 });
    await waitFor(() => expect(readCartCount(document.cookie)).toBe(7));
  });

  it("starts on each option's first value, follows the choice for the price, and adds THAT variant", async () => {
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);

    expect(screen.getByText("$100.00")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });

    expect(screen.getByText("$120.00")).toBeInTheDocument();
    expect(screen.queryByText("$100.00")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-shirt", 1, "v-l"));
  });

  it("strikes through the chosen variant's own compare-at price, and only that one (Plan 2C-1)", () => {
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);

    // S has a compare-at price, L does not.
    expect(screen.getByText("$140.00").tagName).toBe("S");
    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });
    expect(screen.queryByText("$140.00")).not.toBeInTheDocument();
  });

  it("adds the default (first) variant without any interaction", async () => {
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-shirt", 1, "v-s"));
  });

  it("a combination with no variant says so and disables add-to-cart", () => {
    const product = shirt({
      options: [
        { name: "Size", values: ["S", "L"] },
        { name: "Color", values: ["Red", "Blue"] },
      ],
      variants: [
        {
          id: "v-s-red",
          sku: "SHIRT-S-RED",
          priceAmountMinor: 10000,
          currency: "USD",
          selection: { Size: "S", Color: "Red" },
          title: "S / Red",
          compareAtAmountMinor: null,
          sellableWhenOutOfStock: false,
        },
      ],
    });
    render(<VariantPicker product={product} availabilityByVariant={{}} t={en} locale="en" />);

    fireEvent.change(screen.getByLabelText("Choose Color"), { target: { value: "Blue" } });

    expect(screen.getByText(en.product.unavailableCombination)).toBeInTheDocument();
    const button = screen.getByRole("button", { name: en.product.addToCart });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(addToCart).not.toHaveBeenCalled();
  });

  it("a product with no options shows its one price and adds that variant's id", async () => {
    const mug = shirt({
      id: "prod-mug",
      options: [],
      variants: [
        {
          id: "v-mug",
          sku: "MUG-STD",
          priceAmountMinor: 5000,
          currency: "USD",
          selection: null,
          title: null,
          compareAtAmountMinor: null,
          sellableWhenOutOfStock: false,
        },
      ],
    });
    render(<VariantPicker product={mug} availabilityByVariant={{}} t={en} locale="en" />);

    expect(screen.getByText("$50.00")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-mug", 1, "v-mug"));
  });

  it("takes its labels from the Arabic dictionary", () => {
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={ar} locale="ar" />);

    expect(screen.getByLabelText("اختر Size")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ar.product.addToCart })).toBeInTheDocument();
  });

  it("is disabled when the chosen variant is out of stock", () => {
    render(
      <VariantPicker
        product={shirt()}
        availabilityByVariant={{ "v-s": 0, "v-l": 0 }}
        t={en}
        locale="en"
      />,
    );

    expect(screen.getByRole("button", { name: en.product.stock.soldOut })).toBeDisabled();
  });

  it("is out of stock for the chosen size only (Plan 2B-1)", () => {
    render(
      <VariantPicker
        product={shirt()}
        availabilityByVariant={{ "v-s": 0, "v-l": 3 }}
        t={en}
        locale="en"
      />,
    );

    // S (the first value) is chosen: sold out.
    expect(screen.getByRole("button", { name: en.product.stock.soldOut })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent(en.product.stock.soldOut);

    fireEvent.change(screen.getByLabelText("Choose Size"), { target: { value: "L" } });

    expect(screen.getByRole("button", { name: en.product.addToCart })).toBeEnabled();
    expect(screen.queryByText(en.product.outOfStock)).not.toBeInTheDocument();
  });

  it("never disables a variant that sells past zero, and tells the cart so (Plan 2B-1)", async () => {
    render(
      <VariantPicker
        product={shirt()}
        availabilityByVariant={{ "v-s": "unlimited", "v-l": 0 }}
        t={en}
        locale="en"
      />,
    );

    const button = screen.getByRole("button", { name: en.product.addToCart });
    expect(button).toBeEnabled();
    expect(screen.queryByText(en.product.outOfStock)).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-shirt", 1, "v-s", true));
  });

  it("does not disable a variant whose stock is unknown", () => {
    render(
      <VariantPicker product={shirt()} availabilityByVariant={{ "v-l": 0 }} t={en} locale="en" />,
    );

    expect(screen.getByRole("button", { name: en.product.addToCart })).toBeEnabled();
  });

  it("asks the shopper to choose when the server answers choose-variant", async () => {
    addToCart.mockResolvedValue({ ok: false, reason: "choose-variant" });
    render(<VariantPicker product={shirt()} availabilityByVariant={{}} t={en} locale="en" />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    expect(await screen.findByText(en.product.chooseVariant)).toBeInTheDocument();
  });
});
