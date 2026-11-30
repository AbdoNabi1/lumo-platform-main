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

function listen(): { readonly seen: () => number; readonly stop: () => void } {
  const handler = vi.fn();
  window.addEventListener(CART_COUNT_EVENT, handler);
  return {
    seen: () => handler.mock.calls.length,
    stop: () => window.removeEventListener(CART_COUNT_EVENT, handler),
  };
}

describe("CartView tells the header bubble after each successful change", () => {
  it("announces after a successful quantity change", async () => {
    expect.hasAssertions();
    const events = listen();
    changeQuantity.mockResolvedValue({ ok: true });
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.cart.increaseQuantity }));
    await waitFor(() => expect(events.seen()).toBe(1));
    events.stop();
  });

  it("announces after a successful remove", async () => {
    expect.hasAssertions();
    const events = listen();
    removeItem.mockResolvedValue({ ok: true });
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(en.cart.remove, "i") }));
    await waitFor(() => expect(events.seen()).toBe(1));
    events.stop();
  });

  it("announces after a successful clear", async () => {
    expect.hasAssertions();
    const events = listen();
    clearCart.mockResolvedValue({ ok: true });
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.cart.clearCart }));
    await waitFor(() => expect(events.seen()).toBe(1));
    events.stop();
  });

  it("announces nothing when the change fails", async () => {
    expect.hasAssertions();
    const events = listen();
    changeQuantity.mockResolvedValue({ ok: false, reason: "network" });
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.cart.increaseQuantity }));
    await waitFor(() => expect(changeQuantity).toHaveBeenCalledTimes(1));
    await screen.findByText(en.cart.networkErrorBody);
    events.stop();
    expect(events.seen()).toBe(0);
  });
});
