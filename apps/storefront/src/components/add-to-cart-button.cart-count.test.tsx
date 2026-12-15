import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import {
  CART_COUNT_EVENT,
  CART_WRITE_STAMP_COOKIE,
  markCartWritten,
  readCartCount,
  readCartWriteStamp,
} from "@/lib/cart-count";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import { AddToCartButton } from "./add-to-cart-button";

const addToCart = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
vi.mock("@/app/(store)/cart/actions", () => ({
  addToCart: (...args: unknown[]) => addToCart(...args),
}));

beforeEach(() => addToCart.mockReset());

describe("AddToCartButton tells the header bubble", () => {
  it("does not change count, stamp or announce on a stock refusal", async () => {
    document.cookie = "morbeh_cart_count=4; Path=/";
    const before = markCartWritten();
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    addToCart.mockResolvedValue({
      ok: false,
      reason: "limit",
      message: "Only 3 available",
      available: 3,
      inCart: 1,
    });
    render(<AddToCartButton productId="p" outOfStock={false} t={en} />);
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    expect(
      await screen.findByText("You can only add 3 of this item to your cart."),
    ).toBeInTheDocument();
    expect(readCartCount(document.cookie)).toBe(4);
    expect(readCartWriteStamp(document.cookie)).toBe(before);
    expect(seen).not.toHaveBeenCalled();
    window.removeEventListener(CART_COUNT_EVENT, seen);
  });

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

  it("records the count the action returned in the cookie, then announces it (no server write)", async () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=; Max-Age=0; Path=/";
    addToCart.mockResolvedValue({ ok: true, cartCount: 5 });
    const seen = vi.fn();
    let cookieAtEvent = "";
    const onChange = (): void => {
      cookieAtEvent = document.cookie;
      seen();
    };
    window.addEventListener(CART_COUNT_EVENT, onChange);
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    window.removeEventListener(CART_COUNT_EVENT, onChange);
    expect(cookieAtEvent).toContain("morbeh_cart_count=5");
    expect(readCartCount(document.cookie)).toBe(5);
  });

  it("leaves the cookie alone but still announces when the action could not read a count", async () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=2; Path=/";
    addToCart.mockResolvedValue({ ok: true, cartCount: null });
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(readCartCount(document.cookie)).toBe(2);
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

  it.each([[{ ok: true, cartCount: 5 }], [{ ok: true, cartCount: null }]] as const)(
    "raises the cart write stamp on a successful add (%j), so a cached /cart is known stale",
    async (answer) => {
      expect.hasAssertions();
      document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
      const before = markCartWritten();
      addToCart.mockResolvedValue(answer);
      const seen = vi.fn();
      window.addEventListener(CART_COUNT_EVENT, seen);
      render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

      fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

      await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));
      window.removeEventListener(CART_COUNT_EVENT, seen);
      expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(before);
    },
  );

  it("leaves the stamp alone when the add fails", async () => {
    expect.hasAssertions();
    const before = markCartWritten();
    addToCart.mockResolvedValue({ ok: false, reason: "network" });
    render(<AddToCartButton productId="prod-1" outOfStock={false} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));

    expect(await screen.findByText(en.product.addToCartError)).toBeInTheDocument();
    expect(readCartWriteStamp(document.cookie)).toBe(before);
  });
});
