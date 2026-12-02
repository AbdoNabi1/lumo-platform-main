import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import {
  CART_COUNT_COOKIE,
  CART_WRITE_STAMP_COOKIE,
  markCartWritten,
  readCartCount,
  readCartWriteStamp,
} from "@/lib/cart-count";
import { AddToCartButton } from "./add-to-cart-button";
import { CartCountSync } from "./cart-count-sync";
import { CartFreshness } from "./cart-freshness";
import { CartLink } from "./cart-link";

/**
 * The regression behind Sol's finding 1. Adding to the cart no longer re-renders the page (no
 * revalidatePath, no server cookie write), so Next's client Router Cache can still hold the /cart that
 * was rendered BEFORE the add and hand it back on Back. This models that path with a mocked router:
 * the cached render is a component tree rendered with the OLD props (old lines, old count, old stamp).
 */
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }));
const addToCart = vi.fn<(...args: unknown[]) => Promise<CartActionResult>>();
vi.mock("@/app/(store)/cart/actions", () => ({
  addToCart: (...args: unknown[]) => addToCart(...args),
}));

const clear = (): void => {
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
};
beforeEach(() => {
  expect.hasAssertions();
  clear();
  refresh.mockReset();
  addToCart.mockReset();
});
afterEach(() => {
  cleanup();
  clear();
});

/** What the cart page renders for a given cart: its lines, the badge sync and the guard around them. */
function cartPage(renderedStamp: number, count: number, lines: string) {
  return (
    <CartFreshness renderedStamp={renderedStamp}>
      <CartCountSync count={count} renderedStamp={renderedStamp} />
      <p data-testid="lines">{lines}</p>
    </CartFreshness>
  );
}

const badge = () => screen.queryByTestId("cart-count-badge");

describe("CartFreshness: a fresh render is left alone", () => {
  it("does not refresh when the render carries the latest stamp, or when there is no stamp at all", () => {
    render(cartPage(0, 1, "1 x blocks"));
    cleanup();
    const stamp = markCartWritten();
    render(cartPage(stamp, 1, "1 x blocks"));
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByTestId("lines")).toHaveTextContent("1 x blocks");
  });
});

describe("/cart -> product -> add -> Back", () => {
  it("refreshes the restored cart before trusting it, and the badge keeps the newer count", async () => {
    // 1. /cart is visited with one item (rendered under the stamp the shopper had then).
    const renderedStamp = markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=1; Path=/`;
    const first = render(cartPage(renderedStamp, 1, "1 x blocks"));
    expect(refresh).not.toHaveBeenCalled();
    first.unmount(); // navigated to a product page: the cart page is gone, its render stays cached.

    // 2. On the product page the shopper adds another one. The action returns the real count.
    addToCart.mockResolvedValue({ ok: true, cartCount: 2 });
    const product = render(
      <>
        <CartLink href="/cart" t={en} locale="en" preview={false} />
        <AddToCartButton
          productId="00000000-0000-4000-8000-000000000001"
          outOfStock={false}
          t={en}
        />
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: en.product.addToCart }));
    await waitFor(() => expect(badge()).toHaveTextContent("2"));
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(renderedStamp);
    product.unmount();

    // 3. Back: Next restores the cached /cart, still showing 1 item and carrying the old stamp.
    render(
      <>
        <CartLink href="/cart" t={en} locale="en" preview={false} />
        {cartPage(renderedStamp, 1, "1 x blocks")}
      </>,
    );

    // The restored page asks the server for the real cart ...
    expect(refresh).toHaveBeenCalledTimes(1);
    // ... is not interactive or trusted while it does ...
    const guard = screen.getByTestId("lines").parentElement;
    expect(guard).toHaveAttribute("aria-busy", "true");
    expect(guard).toHaveAttribute("inert");
    // ... and the old CartCountSync did not overwrite the newer count.
    expect(readCartCount(document.cookie)).toBe(2);
    expect(badge()).toHaveTextContent("2");
  });

  it("trusts the refreshed render: no further refresh, controls back, badge consistent", async () => {
    const renderedStamp = markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=1; Path=/`;
    // The add happened on another page: a newer stamp and count are in the cookies.
    const latest = markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=2; Path=/`;

    const view = render(cartPage(renderedStamp, 1, "1 x blocks"));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(readCartCount(document.cookie)).toBe(2);

    // router.refresh() lands: the same tree now has the server's answer, rendered under the latest stamp.
    view.rerender(cartPage(latest, 2, "2 x blocks"));

    await waitFor(() =>
      expect(screen.getByTestId("lines").parentElement).not.toHaveAttribute("inert"),
    );
    expect(screen.getByTestId("lines").parentElement).not.toHaveAttribute("aria-busy");
    expect(screen.getByTestId("lines")).toHaveTextContent("2 x blocks");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(readCartCount(document.cookie)).toBe(2);
  });

  it("a refreshed render that is still older (stamp not echoed) does not loop", () => {
    const renderedStamp = markCartWritten();
    markCartWritten();
    const view = render(cartPage(renderedStamp, 1, "1 x blocks"));
    expect(refresh).toHaveBeenCalledTimes(1);

    view.rerender(cartPage(renderedStamp, 1, "1 x blocks (again)"));
    view.rerender(cartPage(renderedStamp, 1, "1 x blocks (and again)"));

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("a restored EMPTY cart (the shopper added to an empty cart) refreshes too", () => {
    const renderedStamp = markCartWritten();
    markCartWritten(); // the add
    render(
      <CartFreshness renderedStamp={renderedStamp}>
        <p data-testid="empty">Your cart is empty</p>
      </CartFreshness>,
    );
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("pageshow (back/forward cache restore)", () => {
  it("refreshes a page restored from the bfcache after a newer cart write", () => {
    const renderedStamp = markCartWritten();
    render(cartPage(renderedStamp, 1, "1 x blocks"));
    expect(refresh).not.toHaveBeenCalled();

    markCartWritten(); // another tab / page added meanwhile
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does nothing on a pageshow when no newer write exists", () => {
    const renderedStamp = markCartWritten();
    render(cartPage(renderedStamp, 1, "1 x blocks"));
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    expect(refresh).not.toHaveBeenCalled();
  });
});
