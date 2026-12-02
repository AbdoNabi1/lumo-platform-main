import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  CART_COUNT_COOKIE,
  CART_COUNT_EVENT,
  CART_WRITE_STAMP_COOKIE,
  markCartWritten,
  readCartCount,
} from "@/lib/cart-count";
import { CartCountSync } from "./cart-count-sync";

/**
 * CartCountSync must never write a count older than the latest client write: a cart page restored from
 * the Router Cache mounts it again with the count it was rendered with, before the add that followed.
 */
const clear = (): void => {
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
};
beforeEach(() => {
  expect.hasAssertions();
  clear();
});
afterEach(() => {
  cleanup();
  clear();
});

describe("CartCountSync and the write stamp", () => {
  it("skips a render older than the latest client write (cookie and bubble untouched)", () => {
    const rendered = markCartWritten();
    markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=2; Path=/`;
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);

    render(<CartCountSync count={1} renderedStamp={rendered} />);

    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(readCartCount(document.cookie)).toBe(2);
    expect(seen).not.toHaveBeenCalled();
  });

  it("syncs a render made under the latest stamp", () => {
    const rendered = markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=9; Path=/`;

    render(<CartCountSync count={3} renderedStamp={rendered} />);

    expect(readCartCount(document.cookie)).toBe(3);
  });

  it("does not raise the stamp itself (a heal is not a cart write)", () => {
    const rendered = markCartWritten();
    document.cookie = `${CART_COUNT_COOKIE}=9; Path=/`;
    const before = document.cookie;

    render(<CartCountSync count={3} renderedStamp={rendered} />);

    expect(before).toContain(`${CART_WRITE_STAMP_COOKIE}=${rendered}`);
    expect(document.cookie).toContain(`${CART_WRITE_STAMP_COOKIE}=${rendered}`);
  });

  it("a render that carries no stamp behaves as before", () => {
    document.cookie = `${CART_COUNT_COOKIE}=9; Path=/`;
    render(<CartCountSync count={3} />);
    expect(readCartCount(document.cookie)).toBe(3);
  });
});
