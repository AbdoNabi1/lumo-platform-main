import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import type { ResolvedCartLine } from "@/lib/cart";
import {
  CART_COUNT_COOKIE,
  CART_WRITE_STAMP_COOKIE,
  markCartWritten,
  readCartWriteStamp,
} from "@/lib/cart-count";
import type { CartSummary } from "@/lib/runtime-api";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import { CartView } from "./cart-view";

/**
 * Quantity, remove and clear are client-marked cart writes too. The stamp is raised BEFORE the action
 * is sent, so the request carries it and the page the action re-renders echoes it (a render that comes
 * back under the older stamp would look stale to the guard).
 */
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

const clear = (): void => {
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
};
beforeEach(() => {
  expect.hasAssertions();
  vi.clearAllMocks();
  clear();
});
afterEach(() => {
  cleanup();
  clear();
});

const cart: CartSummary = {
  id: "00000000-0000-4000-8000-000000000001",
  status: "active",
  currency: "USD",
  isGuest: true,
  items: [],
  subtotalAmountMinor: 4500,
};
const line: ResolvedCartLine = {
  productId: "00000000-0000-4000-8000-000000000002",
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

/** The stamp the browser would send with the action request: read at the moment the action is called. */
function stampAtCall(action: typeof changeQuantity): { readonly value: () => number } {
  let seen = 0;
  action.mockImplementation(async () => {
    seen = readCartWriteStamp(document.cookie);
    return { ok: true };
  });
  return { value: () => seen };
}

describe("CartView raises the write stamp before its mutations", () => {
  it.each([
    [
      "a quantity change",
      () => fireEvent.click(screen.getByRole("button", { name: en.cart.increaseQuantity })),
      changeQuantity,
    ],
    [
      "a remove",
      () => fireEvent.click(screen.getByRole("button", { name: en.cart.remove })),
      removeItem,
    ],
    [
      "a clear",
      () => fireEvent.click(screen.getByRole("button", { name: en.cart.clearCart })),
      clearCart,
    ],
  ] as const)("%s", async (_name, act, action) => {
    const before = markCartWritten();
    const sent = stampAtCall(action);
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);

    act();

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(sent.value()).toBeGreaterThan(before);
  });

  it("does not raise the stamp on a plain render", () => {
    const before = markCartWritten();
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    expect(readCartWriteStamp(document.cookie)).toBe(before);
  });
});
