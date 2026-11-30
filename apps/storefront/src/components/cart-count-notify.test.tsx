import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { CART_COUNT_EVENT } from "@/lib/cart-count";
import { CartCountNotify } from "./cart-count-notify";

afterEach(cleanup);

describe("CartCountNotify (a destination page tells the mounted header to re-read the count)", () => {
  it("dispatches the cart-count event once on mount and renders nothing", () => {
    expect.hasAssertions();
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    const { container } = render(<CartCountNotify />);
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(container).toBeEmptyDOMElement();
  });

  it("does not write any cookie itself", () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=4; Path=/";
    render(<CartCountNotify />);
    expect(document.cookie).toContain("morbeh_cart_count=4");
    document.cookie = "morbeh_cart_count=; Max-Age=0; Path=/";
  });
});
