import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { CART_COUNT_COOKIE, notifyCartChanged } from "@/lib/cart-count";
import { formatNumber } from "@/lib/format";
import { CartLink } from "./cart-link";

function setCount(value: string | null): void {
  document.cookie =
    value === null
      ? `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`
      : `${CART_COUNT_COOKIE}=${value}; Path=/`;
}

beforeEach(() => setCount(null));
afterEach(() => {
  cleanup();
  setCount(null);
});

const link = (props: { locale?: "en" | "ar"; preview?: boolean } = {}) => (
  <CartLink
    href="/cart"
    t={props.locale === "ar" ? ar : en}
    locale={props.locale ?? "en"}
    preview={props.preview ?? false}
  />
);

describe("CartLink — the header cart bubble", () => {
  it("shows no bubble with no cookie, and keeps the plain label", () => {
    expect.hasAssertions();
    render(link());
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
    expect(screen.getByRole("link", { name: en.nav.cart })).toHaveAttribute("href", "/cart");
  });

  it("shows no bubble at 0, and ignores a garbled cookie", () => {
    expect.hasAssertions();
    setCount("0");
    const { unmount } = render(link());
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
    unmount();
    setCount("lots");
    render(link());
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
  });

  it("shows the total quantity (3), and the link is named 'Cart, 3 items'", () => {
    expect.hasAssertions();
    setCount("3");
    render(link());
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent("3");
    expect(screen.getByRole("link", { name: "Cart, 3 items" })).toBeInTheDocument();
  });

  it("uses the singular for one item", () => {
    expect.hasAssertions();
    setCount("1");
    render(link());
    expect(screen.getByRole("link", { name: "Cart, 1 item" })).toBeInTheDocument();
  });

  it("caps the bubble at 99+ but names the real count", () => {
    expect.hasAssertions();
    setCount("150");
    render(link());
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent("99+");
    expect(screen.getByRole("link", { name: "Cart, 150 items" })).toBeInTheDocument();
    cleanup();
    setCount("99");
    render(link());
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent(/^99$/);
  });

  it("updates when a cart action announces a change, and goes away at 0", () => {
    expect.hasAssertions();
    render(link());
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
    act(() => {
      setCount("2");
      notifyCartChanged();
    });
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent("2");
    act(() => {
      setCount("0");
      notifyCartChanged();
    });
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
    expect(screen.getByRole("link", { name: en.nav.cart })).toBeInTheDocument();
  });

  it("re-reads when the tab becomes visible again", () => {
    expect.hasAssertions();
    render(link());
    act(() => {
      setCount("4");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent("4");
  });

  // The wording is count-neutral (no plural noun that is wrong for 2, 11 ...); only the digits follow
  // the locale's number formatting, so the expected labels are spelled out here, not built from the dictionary.
  it.each([
    ["1", "السلة، عنصر واحد"],
    ["2", "السلة، عدد العناصر: "],
    ["3", "السلة، عدد العناصر: "],
    ["11", "السلة، عدد العناصر: "],
    ["150", "السلة، عدد العناصر: "],
  ])("words the Arabic label for %s: %s<digits>", (count, wording) => {
    expect.hasAssertions();
    setCount(count);
    render(link({ locale: "ar" }));
    const expected = count === "1" ? wording : `${wording}${formatNumber("ar", Number(count))}`;
    expect(screen.getByRole("link", { name: expected })).toBeInTheDocument();
  });

  it("keeps the uncapped quantity in the Arabic label while the bubble caps at 99+", () => {
    expect.hasAssertions();
    setCount("150");
    render(link({ locale: "ar" }));
    expect(screen.getByTestId("cart-count-badge")).toHaveTextContent(`${formatNumber("ar", 99)}+`);
    expect(
      screen.getByRole("link", { name: `السلة، عدد العناصر: ${formatNumber("ar", 150)}` }),
    ).toBeInTheDocument();
  });

  it("states the Arabic wording itself, independent of the dictionary entry the component reads", () => {
    expect.hasAssertions();
    expect(ar.nav.cartItems).toBe("السلة، عدد العناصر: {count}");
    expect(ar.nav.cartOneItem).toBe("السلة، عنصر واحد");
  });

  it("sits absolutely at the inline end with logical properties, so it never shifts the layout", () => {
    expect.hasAssertions();
    setCount("3");
    render(link());
    const badge = screen.getByTestId("cart-count-badge");
    expect(badge).toHaveClass("absolute", "end-0", "top-0", "pointer-events-none");
    expect(badge.className).not.toMatch(/(^|\s)(left|right|ml|mr|pl|pr)-/);
    expect(screen.getByRole("link", { name: "Cart, 3 items" })).toHaveClass("relative");
    expect(badge).toHaveAttribute("aria-hidden", "true");
  });

  it("shows nothing in a preview (view-only, the owner's own cart is not part of it)", () => {
    expect.hasAssertions();
    setCount("3");
    render(link({ preview: true }));
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
    expect(screen.getByRole("link", { name: en.nav.cart })).toBeInTheDocument();
  });
});
