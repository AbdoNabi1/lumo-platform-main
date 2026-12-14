import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import {
  CART_COUNT_COOKIE,
  CART_COUNT_EVENT,
  CART_WRITE_STAMP_COOKIE,
  readCartCount,
  readCartWriteStamp,
} from "@/lib/cart-count";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";

/**
 * The thank-you page's header bubble (D2/D25/A7), through the REAL page: it syncs the cart's real
 * quantity with the cart write stamp the page was rendered under, so a receipt handed back later
 * can never overwrite a newer cart, an unreadable count syncs nothing, and a missing/foreign/preview
 * page never touches the count.
 */

const SESSION_ID = "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    }),
}));

const request = vi.hoisted(() => ({ token: null as string | null }));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => "en",
  getPreviewToken: async () => request.token,
  getRequestShell: async () => ({ footer: { policies: [] } }),
}));

const order = vi.hoisted(() => ({ summary: null as unknown }));
const getCheckoutSession = vi.hoisted(() =>
  vi.fn(async (id: string, sessionRef: string) =>
    id === "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34" &&
    sessionRef === "guest-owner" &&
    order.summary !== null
      ? { status: 200, body: order.summary }
      : { status: 404, body: null },
  ),
);
const cart = vi.hoisted(() => ({
  result: (): Promise<{ status: number; body: unknown }> =>
    Promise.resolve({ status: 200, body: { cart: null } }),
}));
const getCurrentCart = vi.hoisted(() => vi.fn(() => cart.result()));
vi.mock("@/lib/runtime-api", () => ({ getCheckoutSession, getCurrentCart }));
vi.mock("@/lib/customer-session", () => ({
  CUSTOMER_SESSION_COOKIE: "customer",
  resolveCurrentCustomer: async () => ({ status: "signed-out" }),
}));

const { default: ThankYouPage } = await import("./page");

function receipt(): CheckoutSessionSummary {
  return {
    id: SESSION_ID,
    status: "completed",
    currency: "EGP",
    items: [],
    totals: null,
    shippingAddress: null,
    billingAddress: null,
    contactEmail: "mona@example.com",
    selectedShippingMethod: null,
    selectedPaymentMethod: "cod",
    orderRef: "0b3f6c2e-1111-4222-8333-444455556666",
    orderNumber: "1001",
  };
}

function cartOf(...quantities: number[]) {
  return {
    status: 200,
    body: { cart: { items: quantities.map((quantity) => ({ quantity })) } },
  };
}

function setBrowser(count: number | null, stamp: number | null): void {
  if (count !== null) document.cookie = `${CART_COUNT_COOKIE}=${count}; Path=/`;
  if (stamp !== null) document.cookie = `${CART_WRITE_STAMP_COOKIE}=${stamp}; Path=/`;
}

function clearBrowser(): void {
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
}

/** Renders the page, with the bubble events counted. */
async function renderPage(): Promise<{ events: number }> {
  const seen = { events: 0 };
  const listener = (): void => {
    seen.events += 1;
  };
  window.addEventListener(CART_COUNT_EVENT, listener);
  const view = render(
    await ThankYouPage({ params: Promise.resolve({ checkoutSessionId: SESSION_ID }) }),
  );
  void view;
  window.removeEventListener(CART_COUNT_EVENT, listener);
  return seen;
}

beforeEach(() => {
  clearBrowser();
  jar.clear();
  jar.set("morbeh-storefront-guest-session", "guest-owner");
  request.token = null;
  order.summary = receipt();
  cart.result = () => Promise.resolve({ status: 200, body: { cart: null } });
  getCheckoutSession.mockClear();
  getCurrentCart.mockClear();
});
afterEach(() => {
  cleanup();
  clearBrowser();
});

describe("thank-you page: the header bubble", () => {
  it("5 -> 0: the cart the order emptied zeroes a stale bubble, and tells it once", async () => {
    expect.hasAssertions();
    setBrowser(5, 1);
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(0);
    expect(seen.events).toBe(1);
    expect(getCurrentCart).toHaveBeenCalledWith("guest-owner");
  });

  it("shows the REAL count, not a blind 0: a replacement cart with 3 pieces writes 3", async () => {
    expect.hasAssertions();
    cart.result = () => Promise.resolve(cartOf(2, 1));
    setBrowser(5, 1);
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(3);
    expect(seen.events).toBe(1);
  });

  it("an unreadable count syncs nothing: the cookie keeps its value and no event fires (never a guessed 0)", async () => {
    expect.hasAssertions();
    cart.result = () => Promise.resolve({ status: 500, body: null });
    setBrowser(5, 1);
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(5);
    expect(seen.events).toBe(0);
  });

  it("a cart read that throws is the same: nothing is synced", async () => {
    expect.hasAssertions();
    cart.result = () => Promise.reject(new Error("network"));
    setBrowser(5, 1);
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(5);
    expect(seen.events).toBe(0);
  });

  it("a stale cached receipt (rendered at stamp 1, count 0) never overwrites a newer cart (stamp 2, count 3)", async () => {
    expect.hasAssertions();
    // the browser added to a new cart AFTER this receipt was rendered
    setBrowser(3, 2);
    // the page echoes the stamp it was rendered under: 1
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(3);
    expect(readCartWriteStamp(document.cookie)).toBe(2);
    expect(seen.events).toBe(0);
  });

  it("a receipt rendered under the current stamp does sync", async () => {
    expect.hasAssertions();
    setBrowser(3, 2);
    jar.set(CART_WRITE_STAMP_COOKIE, "2");
    await renderPage();

    expect(readCartCount(document.cookie)).toBe(0);
  });

  it("a visitor with no stamp cookie at all still gets the fresh count", async () => {
    expect.hasAssertions();
    setBrowser(4, null);
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(0);
    expect(seen.events).toBe(1);
  });

  it("a foreign or unknown order renders no sync, and does not even read the cart", async () => {
    expect.hasAssertions();
    jar.set("morbeh-storefront-guest-session", "guest-someone-else");
    setBrowser(5, 1);
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(5);
    expect(seen.events).toBe(0);
    expect(getCurrentCart).not.toHaveBeenCalled();
  });

  it("a session with no order yet renders no sync", async () => {
    expect.hasAssertions();
    order.summary = { ...receipt(), orderRef: null, orderNumber: null };
    setBrowser(5, 1);
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(5);
    expect(seen.events).toBe(0);
    expect(getCurrentCart).not.toHaveBeenCalled();
  });

  it("a preview renders no sync and reads neither the order nor the cart", async () => {
    expect.hasAssertions();
    request.token = "tok";
    setBrowser(5, 1);
    const seen = await renderPage();

    expect(readCartCount(document.cookie)).toBe(5);
    expect(seen.events).toBe(0);
    expect(getCheckoutSession).not.toHaveBeenCalled();
    expect(getCurrentCart).not.toHaveBeenCalled();
  });
});
