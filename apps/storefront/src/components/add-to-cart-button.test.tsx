import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import { AddToCartButton } from "./add-to-cart-button";
import { PreviewModeProvider } from "./preview-mode";

const addToCart =
  vi.fn<
    (
      productId: string,
      quantity: number,
      variantId: string | undefined,
    ) => Promise<CartActionResult>
  >();
vi.mock("@/app/(store)/cart/actions", () => ({
  addToCart: (productId: string, quantity: number, variantId: string | undefined) =>
    addToCart(productId, quantity, variantId),
}));

beforeEach(() => {
  addToCart.mockReset();
});

describe("AddToCartButton (Task 9 entry point)", () => {
  it("uses total available for a structured stock refusal", async () => {
    addToCart.mockResolvedValue({
      ok: false,
      reason: "limit",
      message: "Only 3 available",
      available: 3,
      inCart: 1,
    });
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    expect(
      await screen.findByText("You can only add 3 of this item to your cart."),
    ).toBeInTheDocument();
  });

  it.each([
    [0, 0, "is already sold out"],
    [3, 3, "can't add more"],
  ] as const)("isolates the title for stock %i held %i", async (available, inCart, text) => {
    addToCart.mockResolvedValue({
      ok: false,
      reason: "limit",
      message: "server text",
      available,
      inCart,
    });
    render(
      <AddToCartButton
        productId="p"
        productName="Shirt قميص"
        outOfStock={false}
        t={en}
        locale="en"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    const title = await screen.findByText("Shirt قميص");
    expect(title.tagName).toBe("BDI");
    expect(title.parentElement).toHaveTextContent(text);
    expect(screen.queryByText("server text")).not.toBeInTheDocument();
  });

  it("formats the stock refusal count in Arabic", async () => {
    addToCart.mockResolvedValue({
      ok: false,
      reason: "limit",
      message: "Only 3 available",
      available: 3,
      inCart: 1,
    });
    render(
      <AddToCartButton productId="p" productName="قميص" outOfStock={false} t={ar} locale="ar" />,
    );
    fireEvent.click(screen.getByRole("button", { name: ar.product.addToCart }));
    expect(
      await screen.findByText(`تقدر تضيف ${formatNumber("ar", 3)} بس من المنتج ده لسلتك.`),
    ).toBeInTheDocument();
  });

  it("adds a single unit of the product and shows the success state with a link to the cart", async () => {
    addToCart.mockResolvedValue({ ok: true });
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    await waitFor(() => expect(addToCart).toHaveBeenCalledWith("prod-1", 1, undefined));
    expect(await screen.findByText(en.product.addedToCart)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: en.product.viewCart })).toHaveAttribute(
      "href",
      "/cart",
    );
  });

  it("shows the unavailable message when the action reports reason: 'unavailable'", async () => {
    addToCart.mockResolvedValue({ ok: false, reason: "unavailable" });
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    expect(await screen.findByText(en.product.addToCartUnavailable)).toBeInTheDocument();
  });

  it("shows a generic error for ownership/network failures", async () => {
    addToCart.mockResolvedValue({ ok: false, reason: "network" });
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    expect(await screen.findByText(en.product.addToCartError)).toBeInTheDocument();
  });

  it("is disabled when out of stock and never calls the action", () => {
    render(<AddToCartButton productId="prod-1" outOfStock t={en} />);

    const button = screen.getByRole("button", { name: en.product.addToCart });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(addToCart).not.toHaveBeenCalled();
  });

  it("is disabled with a note in preview (view-only)", () => {
    render(
      <PreviewModeProvider token="tok">
        <AddToCartButton productId="p" outOfStock={false} t={en} />
      </PreviewModeProvider>,
    );
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.getByText(en.preview.unavailable)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(addToCart).not.toHaveBeenCalled();
  });

  it("stays enabled outside a preview (a null token)", () => {
    render(
      <PreviewModeProvider token={null}>
        <AddToCartButton productId="p" outOfStock={false} t={en} />
      </PreviewModeProvider>,
    );
    expect(screen.getByRole("button")).toBeEnabled();
    expect(screen.queryByText(en.preview.unavailable)).toBeNull();
  });
});
