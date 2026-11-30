import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import { CART_COUNT_EVENT } from "@/lib/cart-count";
import type { ResolvedWishlistLine } from "@/lib/wishlist";
import type { WishlistActionResult } from "@/app/(store)/account/wishlist/actions";
import { WishlistView } from "./wishlist-view";

const moveToCart = vi.fn<(productRef: string) => Promise<WishlistActionResult>>();
const removeFromWishlist = vi.fn<(productRef: string) => Promise<WishlistActionResult>>();
vi.mock("@/app/(store)/account/wishlist/actions", () => ({
  moveToCart: (productRef: string) => moveToCart(productRef),
  removeFromWishlist: (productRef: string) => removeFromWishlist(productRef),
  shareWishlistProduct: vi.fn(),
}));
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const lines: readonly ResolvedWishlistLine[] = [
  {
    productRef: "prod-1",
    name: "Mug",
    slug: "mug",
    addedAt: "2026-11-01T00:00:00Z",
    shareToken: null,
  },
];

beforeEach(() => vi.clearAllMocks());

function listen(): { readonly seen: () => number; readonly stop: () => void } {
  const handler = vi.fn();
  window.addEventListener(CART_COUNT_EVENT, handler);
  return {
    seen: () => handler.mock.calls.length,
    stop: () => window.removeEventListener(CART_COUNT_EVENT, handler),
  };
}

describe("WishlistView — move to cart and the header bubble", () => {
  it("tells the header to re-read its count after a successful move", async () => {
    expect.hasAssertions();
    moveToCart.mockResolvedValue({ ok: true });
    const events = listen();
    render(<WishlistView lines={lines} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.wishlist.moveToCart }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(events.seen()).toBe(1);
    events.stop();
  });

  it("does not notify when the move fails (the cart, and so the count, did not change)", async () => {
    expect.hasAssertions();
    moveToCart.mockResolvedValue({ ok: false, reason: "cart" });
    const events = listen();
    render(<WishlistView lines={lines} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.wishlist.moveToCart }));

    await screen.findByRole("alert");
    expect(events.seen()).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
    events.stop();
  });

  it("does not notify for a remove (it never touches the cart)", async () => {
    expect.hasAssertions();
    removeFromWishlist.mockResolvedValue({ ok: true });
    const events = listen();
    render(<WishlistView lines={lines} t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.wishlist.remove }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(events.seen()).toBe(0);
    events.stop();
  });
});
