import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { CART_COUNT_COOKIE, CART_COUNT_EVENT, readCartCount } from "@/lib/cart-count";
import { CartCountSync } from "./cart-count-sync";

const clear = (): void => {
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
};
beforeEach(clear);
afterEach(() => {
  cleanup();
  clear();
});

describe("CartCountSync (a stale cookie self-heals on the cart page)", () => {
  it("writes the real total and tells the bubble when the cookie disagrees", () => {
    expect.hasAssertions();
    document.cookie = `${CART_COUNT_COOKIE}=9; Path=/`;
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<CartCountSync count={3} />);
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(readCartCount(document.cookie)).toBe(3);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("writes 0 for an empty cart over a stale count", () => {
    expect.hasAssertions();
    document.cookie = `${CART_COUNT_COOKIE}=4; Path=/`;
    render(<CartCountSync count={0} />);
    expect(document.cookie).toContain(`${CART_COUNT_COOKIE}=0`);
  });

  it("does nothing when the cookie already agrees", () => {
    expect.hasAssertions();
    document.cookie = `${CART_COUNT_COOKIE}=3; Path=/`;
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    render(<CartCountSync count={3} />);
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).not.toHaveBeenCalled();
  });
});
