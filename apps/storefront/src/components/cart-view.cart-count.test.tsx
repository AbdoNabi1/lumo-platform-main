import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import type { ResolvedCartLine } from "@/lib/cart";
import { CART_COUNT_EVENT } from "@/lib/cart-count";
import type { CartSummary } from "@/lib/runtime-api";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import { CartView } from "./cart-view";

const changeQuantity = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
const removeItem = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
const clearCart = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
vi.mock("@/app/(store)/cart/actions", () => ({
  changeQuantity: (...args: unknown[]) => changeQuantity(...args),
  removeItem: (...args: unknown[]) => removeItem(...args),
  clearCart: (...args: unknown[]) => clearCart(...args),
}));
vi.mock("@/app/(store)/checkout/actions", () => ({ startCheckout: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

beforeEach(() => vi.clearAllMocks());

const cart: CartSummary = {
  id: "cart-1",
  status: "active",
  currency: "USD",
  isGuest: true,
  items: [],
  subtotalAmountMinor: 4500,
};
const line: ResolvedCartLine = {
  productId: "prod-1",
  variantId: null,
  variantTitle: null,
  name: "Wooden Blocks",
  slug: "wooden-blocks",
  quantity: 3,
  unitPriceAmountMinor: 1500,
  currency: "USD",
  lineTotalAmountMinor: 4500,
  imageUrl: null,
};

describe("CartView tells the header bubble after each successful change", () => {
  it("quantity, remove and clear each announce; a failure does not", async () => {
    expect.hasAssertions();
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);

    changeQuantity.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: en.cart.increaseQuantity }));
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(1));

    removeItem.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(en.cart.remove, "i") }));
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(2));

    clearCart.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole("button", { name: en.cart.clearCart }));
    await waitFor(() => expect(seen).toHaveBeenCalledTimes(3));

    changeQuantity.mockResolvedValue({ ok: false, reason: "network" });
    fireEvent.click(screen.getByRole("button", { name: en.cart.increaseQuantity }));
    await waitFor(() => expect(changeQuantity).toHaveBeenCalledTimes(2));
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(3);
  });
});
