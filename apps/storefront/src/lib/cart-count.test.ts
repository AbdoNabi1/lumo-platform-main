import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CART_COUNT_COOKIE,
  CART_COUNT_COOKIE_OPTIONS,
  CART_COUNT_EVENT,
  CART_COUNT_MAX_AGE_SECONDS,
  bubbleText,
  cartCountCookieAssignment,
  cartTotalQuantity,
  notifyCartChanged,
  parseCartCount,
  readCartCount,
  setCartCountClient,
} from "./cart-count";
import { GUEST_SESSION_COOKIE_OPTIONS } from "./cart";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("cartTotalQuantity", () => {
  it("sums the quantity of every line, not the number of lines", () => {
    expect.hasAssertions();
    expect(cartTotalQuantity({ items: [{ quantity: 3 }, { quantity: 2 }] })).toBe(5);
    expect(cartTotalQuantity({ items: [{ quantity: 3 }] })).toBe(3);
    expect(cartTotalQuantity({ items: [] })).toBe(0);
  });

  it("is null when the body carries no readable lines, so the caller leaves the cookie alone", () => {
    expect.hasAssertions();
    expect(cartTotalQuantity(null)).toBeNull();
    expect(cartTotalQuantity({})).toBeNull();
    expect(cartTotalQuantity({ items: "x" })).toBeNull();
    expect(cartTotalQuantity({ items: [{ quantity: "3" }] })).toBeNull();
    expect(cartTotalQuantity({ items: [{ quantity: -1 }] })).toBeNull();
  });
});

describe("parseCartCount / readCartCount", () => {
  it("reads a whole number and treats anything else as 0", () => {
    expect.hasAssertions();
    expect(parseCartCount("3")).toBe(3);
    expect(parseCartCount("0")).toBe(0);
    expect(parseCartCount(undefined)).toBe(0);
    expect(parseCartCount("-4")).toBe(0);
    expect(parseCartCount("3.5")).toBe(0);
    expect(parseCartCount("abc")).toBe(0);
    expect(parseCartCount("99999999999")).toBe(0);
  });

  it("finds the cookie among others in a cookie string", () => {
    expect.hasAssertions();
    expect(readCartCount(`a=1; ${CART_COUNT_COOKIE}=7; b=2`)).toBe(7);
    expect(readCartCount("a=1; b=2")).toBe(0);
    expect(readCartCount("")).toBe(0);
    expect(readCartCount(`x${CART_COUNT_COOKIE}=7`)).toBe(0);
  });
});

describe("cookie attributes", () => {
  it("is readable by script, SameSite=Lax, path /, and lives as long as the guest cart cookie", () => {
    expect.hasAssertions();
    expect(CART_COUNT_COOKIE).toBe("morbeh_cart_count");
    expect(CART_COUNT_COOKIE_OPTIONS).toMatchObject({
      path: "/",
      httpOnly: false,
      sameSite: "lax",
      maxAge: GUEST_SESSION_COOKIE_OPTIONS.maxAge,
    });
    expect(CART_COUNT_MAX_AGE_SECONDS).toBe(GUEST_SESSION_COOKIE_OPTIONS.maxAge);
  });

  it("is Secure in production only", async () => {
    expect.hasAssertions();
    expect(CART_COUNT_COOKIE_OPTIONS.secure).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const prod = await import("./cart-count");
    expect(prod.CART_COUNT_COOKIE_OPTIONS.secure).toBe(true);
  });

  it("writes the same attributes from the browser", () => {
    expect.hasAssertions();
    const plain = cartCountCookieAssignment(3, false);
    expect(plain).toBe(
      `morbeh_cart_count=3; Max-Age=${CART_COUNT_MAX_AGE_SECONDS}; Path=/; SameSite=Lax`,
    );
    expect(plain).not.toMatch(/HttpOnly/i);
    expect(cartCountCookieAssignment(3, true)).toMatch(/; Secure$/);
    expect(cartCountCookieAssignment(-2, false)).toMatch(/^morbeh_cart_count=0;/);
    expect(cartCountCookieAssignment(Number.NaN, false)).toMatch(/^morbeh_cart_count=0;/);
  });
});

describe("bubbleText / notifyCartChanged", () => {
  it("shows the number up to 99 and 99+ above it", () => {
    expect.hasAssertions();
    const plain = (value: number): string => String(value);
    expect(bubbleText(3, plain)).toBe("3");
    expect(bubbleText(99, plain)).toBe("99");
    expect(bubbleText(100, plain)).toBe("99+");
  });

  it("dispatches the event the header listens for", () => {
    expect.hasAssertions();
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    notifyCartChanged();
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("setCartCountClient", () => {
  it("writes the given count to the cookie and tells the header, whatever was there before", () => {
    expect.hasAssertions();
    document.cookie = `${CART_COUNT_COOKIE}=9; Path=/`;
    const seen = vi.fn();
    window.addEventListener(CART_COUNT_EVENT, seen);
    setCartCountClient(3);
    expect(readCartCount(document.cookie)).toBe(3);
    setCartCountClient(0);
    expect(readCartCount(document.cookie)).toBe(0);
    window.removeEventListener(CART_COUNT_EVENT, seen);
    expect(seen).toHaveBeenCalledTimes(2);
    document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
  });
});
