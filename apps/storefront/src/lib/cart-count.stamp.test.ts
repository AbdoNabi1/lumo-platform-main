import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CART_COUNT_COOKIE,
  CART_WRITE_STAMP_COOKIE,
  cartWriteStampCookieAssignment,
  markCartWritten,
  parseCartWriteStamp,
  readCartWriteStamp,
  setCartCountClient,
} from "./cart-count";

/**
 * The write stamp is the monotonic number every client-side cart write leaves in a cookie next to the
 * count cookie. A cart page render echoes the stamp it was rendered under: a render older than the
 * latest stamp is stale (a cached /cart restored by Back) and must neither be trusted nor sync the badge.
 */
const clear = (): void => {
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
};
beforeEach(() => {
  expect.hasAssertions();
  clear();
});
afterEach(() => {
  vi.useRealTimers();
  clear();
});

describe("parseCartWriteStamp / readCartWriteStamp", () => {
  it("reads a whole number, and treats anything else (absent, garbled, huge) as 0", () => {
    expect(parseCartWriteStamp("1700000000123")).toBe(1_700_000_000_123);
    for (const bad of [undefined, null, "", "abc", "-5", "1.5", "9".repeat(17)]) {
      expect(parseCartWriteStamp(bad)).toBe(0);
    }
  });

  it("finds the stamp among other cookies", () => {
    expect(readCartWriteStamp(`a=b; ${CART_WRITE_STAMP_COOKIE}=42; c=d`)).toBe(42);
    expect(readCartWriteStamp("a=b")).toBe(0);
  });
});

describe("markCartWritten", () => {
  it("writes a cookie stamp and returns it", () => {
    const stamp = markCartWritten();
    expect(stamp).toBeGreaterThan(0);
    expect(readCartWriteStamp(document.cookie)).toBe(stamp);
  });

  it("is strictly increasing, even inside one millisecond", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const first = markCartWritten();
    const second = markCartWritten();
    const third = markCartWritten();
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  it("never goes backwards when the clock does (or another tab is ahead)", () => {
    document.cookie = `${CART_WRITE_STAMP_COOKIE}=1900000000000; Path=/`;
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    expect(markCartWritten()).toBe(1_900_000_000_001);
  });
});

describe("the stamp cookie", () => {
  it("has the count cookie's attributes: 30 days, Lax, path /, Secure only over https", () => {
    const http = cartWriteStampCookieAssignment(7, false);
    expect(http).toBe(`${CART_WRITE_STAMP_COOKIE}=7; Max-Age=2592000; Path=/; SameSite=Lax`);
    expect(cartWriteStampCookieAssignment(7, true)).toBe(`${http}; Secure`);
  });
});

describe("setCartCountClient", () => {
  it("is a client write: it records the count and raises the stamp", () => {
    const before = markCartWritten();
    setCartCountClient(4);
    expect(document.cookie).toContain(`${CART_COUNT_COOKIE}=4`);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(before);
  });
});
