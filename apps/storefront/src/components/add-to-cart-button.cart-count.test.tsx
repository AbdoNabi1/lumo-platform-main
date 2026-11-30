import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import { CART_COUNT_EVENT } from "@/lib/cart-count";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import { AddToCartButton } from "./add-to-cart-button";

const addToCart = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
vi.mock("@/app/(store)/cart/actions", () => ({
  addToCart: (...args: unknown[]) => addToCart(...args),
}));

beforeEach(() => addToCart.mockReset());

describe("AddToCartButton tells the header bubble", () => {
  it("announces a cart change after a successful add", async () => {
    expect.hasAssertions();
    addToCart.mockResolvedValue({ ok: true });
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    window.removeEventListener(CART_COUNT_EVENT, seen);
  });

  it("announces nothing when the add fails", async () => {
    expect.hasAssertions();
    addToCart.mockResolvedValue({ ok: false, reason: "network" });
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    expect(await screen.findByText(en.product.addToCartError)).toBeInTheDocument();
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
