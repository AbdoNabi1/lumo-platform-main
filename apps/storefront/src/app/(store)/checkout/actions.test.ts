import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CheckoutSessionSummary,
  CurrentCartResponse,
  ShippingQuoteSummary,
} from "@/lib/runtime-api";

const KEY = "00000000-0000-4000-8000-000000000001";
const PAY_KEY = "00000000-0000-4000-8000-000000000002";

const getCheckoutSession = vi.fn();
const getCurrentCart = vi.fn();
const startCheckoutApi = vi.fn();
const loadCheckoutItems = vi.fn();
const setCheckoutShippingAddress = vi.fn();
const setCheckoutBillingAddress = vi.fn();
const setCheckoutContact = vi.fn();
const requestCheckoutShippingQuote = vi.fn();
const selectCheckoutShipping = vi.fn();
const requestCheckoutTax = vi.fn();
const selectCheckoutPayment = vi.fn();
const recalculateCheckoutApi = vi.fn();
const completeCheckoutApi = vi.fn();
const initiateCheckoutPayment = vi.fn();
const applyCheckoutDiscountCode = vi.fn();
const removeCheckoutDiscountCode = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  getCheckoutSession: (...args: unknown[]) => getCheckoutSession(...args),
  getCurrentCart: (...args: unknown[]) => getCurrentCart(...args),
  startCheckout: (...args: unknown[]) => startCheckoutApi(...args),
  loadCheckoutItems: (...args: unknown[]) => loadCheckoutItems(...args),
  setCheckoutShippingAddress: (...args: unknown[]) => setCheckoutShippingAddress(...args),
  setCheckoutBillingAddress: (...args: unknown[]) => setCheckoutBillingAddress(...args),
  setCheckoutContact: (...args: unknown[]) => setCheckoutContact(...args),
  requestCheckoutShippingQuote: (...args: unknown[]) => requestCheckoutShippingQuote(...args),
  selectCheckoutShipping: (...args: unknown[]) => selectCheckoutShipping(...args),
  requestCheckoutTax: (...args: unknown[]) => requestCheckoutTax(...args),
  selectCheckoutPayment: (...args: unknown[]) => selectCheckoutPayment(...args),
  recalculateCheckout: (...args: unknown[]) => recalculateCheckoutApi(...args),
  completeCheckout: (...args: unknown[]) => completeCheckoutApi(...args),
  initiateCheckoutPayment: (...args: unknown[]) => initiateCheckoutPayment(...args),
  applyCheckoutDiscountCode: (...args: unknown[]) => applyCheckoutDiscountCode(...args),
  removeCheckoutDiscountCode: (...args: unknown[]) => removeCheckoutDiscountCode(...args),
}));

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

let cookieStore = new Map<string, string>();
let requestHeaders = new Map<string, string>();
const cookieSet = vi.fn((name: string, value: string) => {
  cookieStore.set(name, value);
});
const cookieDelete = vi.fn((name: string) => {
  cookieStore.delete(name);
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStore.get(name);
      return value === undefined ? undefined : { value };
    },
    set: cookieSet,
    delete: cookieDelete,
  }),
  headers: async () => ({ get: (name: string) => requestHeaders.get(name) ?? null }),
}));

// Imported after the mocks above so the module under test picks them up.
const actions = await import("./actions");

function cartResponse(overrides: Partial<CurrentCartResponse["cart"]> = {}): {
  readonly status: number;
  readonly body: CurrentCartResponse;
} {
  return {
    status: 200,
    body: {
      cart: {
        id: "cart-1",
        status: "active",
        currency: "USD",
        isGuest: true,
        items: [],
        subtotalAmountMinor: 0,
        ...overrides,
      },
    },
  };
}

function session(overrides: Partial<CheckoutSessionSummary> = {}): CheckoutSessionSummary {
  return {
    id: "checkout-1",
    status: "started",
    currency: "USD",
    items: [],
    totals: null,
    shippingAddress: null,
    billingAddress: null,
    contactEmail: null,
    selectedShippingMethod: null,
    selectedPaymentMethod: null,
    orderRef: null,
    ...overrides,
  };
}

const address = { line1: "1 Main St", city: "Springfield", postalCode: "00000", country: "US" };

beforeEach(() => {
  cookieStore = new Map();
  requestHeaders = new Map();
  vi.clearAllMocks();
});

describe("startCheckout — session cookie handling", () => {
  it("never mints a session — a missing guest session cookie is an ownership error", async () => {
    const result = await actions.startCheckout("cart-1");

    expect(result).toEqual({ ok: false, reason: "ownership" });
    expect(getCurrentCart).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it("starts a checkout session, loads items, and stores the checkout-session cookie on success", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    getCurrentCart.mockResolvedValue(cartResponse());
    startCheckoutApi.mockResolvedValue({ status: 201, body: session() });
    loadCheckoutItems.mockResolvedValue({ status: 200, body: session() });

    const result = await actions.startCheckout("cart-1");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1" });
    expect(startCheckoutApi).toHaveBeenCalledWith("session-a", "cart-1", "USD");
    expect(loadCheckoutItems).toHaveBeenCalledWith("checkout-1", "session-a", "cart-1");
    expect(cookieSet).toHaveBeenCalledWith(
      "morbeh_checkout_session",
      "checkout-1",
      expect.objectContaining({ httpOnly: true }),
    );
  });

  it("a failure reading the current cart never calls startCheckout", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    getCurrentCart.mockResolvedValue({ status: 500, body: null });

    const result = await actions.startCheckout("cart-1");

    expect(result).toEqual({ ok: false, reason: "network" });
    expect(startCheckoutApi).not.toHaveBeenCalled();
  });
});

describe("startCheckout — stale current cart preflight", () => {
  beforeEach(() => {
    startCheckoutApi.mockResolvedValue({ status: 201, body: session() });
    loadCheckoutItems.mockResolvedValue({ status: 200, body: session() });
  });
  afterEach(() => {
    getCurrentCart.mockReset();
    startCheckoutApi.mockReset();
    loadCheckoutItems.mockReset();
  });
  it.each([
    ["no current cart", { cart: null }],
    ["replacement cart", cartResponse({ id: "cart-2" }).body],
  ])("refuses %s without checkout writes", async (_label, body) => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    cookieStore.set("morbeh_checkout_session", "old");
    getCurrentCart.mockResolvedValue({ status: 200, body });
    expect(await actions.startCheckout("cart-1")).toEqual({ ok: false, reason: "cart-conflict" });
    expect(startCheckoutApi).not.toHaveBeenCalled();
    expect(loadCheckoutItems).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
    expect(cookieDelete).not.toHaveBeenCalled();
    expect(cookieStore.get("morbeh_checkout_session")).toBe("old");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    ["null body", null],
    ["missing cart", {}],
    ["missing id", { cart: { currency: "USD" } }],
    ["blank id", { cart: { id: " ", currency: "USD" } }],
    ["numeric id", { cart: { id: 4, currency: "USD" } }],
    ["missing currency", { cart: { id: "cart-1" } }],
  ])("keeps malformed %s as network", async (_label, body) => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    getCurrentCart.mockResolvedValue({ status: 200, body });
    expect(await actions.startCheckout("cart-1")).toEqual({ ok: false, reason: "network" });
    expect(startCheckoutApi).not.toHaveBeenCalled();
    expect(loadCheckoutItems).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it("keeps API 404 ownership after a matching preflight", async () => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    getCurrentCart.mockResolvedValue(cartResponse());
    startCheckoutApi.mockResolvedValue({ status: 404, body: null });
    expect(await actions.startCheckout("cart-1")).toEqual({ ok: false, reason: "ownership" });
    expect(loadCheckoutItems).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
  });
});

describe("status → reason mapping (shared by every mutating action)", () => {
  it.each([
    [404, "ownership"],
    [422, "validation"],
    [409, "unavailable"],
    [500, "network"],
    [0, "network"],
  ] as const)("status %i maps to reason %s", async (status, reason) => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue({ status, body: null });

    const result = await actions.setShippingAddress("checkout-1", address);

    expect(result).toEqual({ ok: false, reason });
  });

  it("a 2xx response maps to ok with the checkoutSessionId echoed back, and revalidates /checkout", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue({ status: 200, body: session() });

    const result = await actions.setShippingAddress("checkout-1", address);

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1" });
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });
});

describe("the recipient on the shipping address (Plan 3A)", () => {
  it("forwards the name and phone to the runtime API untouched", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue({ status: 200, body: session() });

    await actions.setShippingAddress("checkout-1", {
      ...address,
      name: "Mona Ali",
      phone: "+201012345678",
    });

    expect(setCheckoutShippingAddress).toHaveBeenCalledWith(
      "checkout-1",
      "session-a",
      expect.objectContaining({ name: "Mona Ali", phone: "+201012345678" }),
    );
  });
});

describe("every mutating action requires an existing guest session — none mints one", () => {
  it.each([
    ["setShippingAddress", () => actions.setShippingAddress("checkout-1", address)],
    ["setBillingAddress", () => actions.setBillingAddress("checkout-1", address)],
    ["setContactEmail", () => actions.setContactEmail("checkout-1", "guest@example.com")],
    ["requestShippingQuote", () => actions.requestShippingQuote("checkout-1")],
    ["selectShipping", () => actions.selectShipping("checkout-1", "standard")],
    ["requestTax", () => actions.requestTax("checkout-1")],
    ["selectPayment", () => actions.selectPayment("checkout-1", "pm_1", "stripe")],
    ["recalculate", () => actions.recalculate("checkout-1")],
    ["completeCheckout", () => actions.completeCheckout("checkout-1", KEY)],
    ["initiatePayment", () => actions.initiatePayment("checkout-1", PAY_KEY)],
  ] as const)("%s returns an ownership error with no guest session cookie", async (_name, call) => {
    const result = await call();

    expect(result).toEqual({ ok: false, reason: "ownership" });
    expect(cookieSet).not.toHaveBeenCalled();
  });
});

describe("setContactEmail (WP-1, G-52)", () => {
  it("sends the email with the server-held guest sessionRef — never one the caller supplies — and does not re-render", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutContact.mockResolvedValue({ status: 200, body: session() });

    const result = await actions.setContactEmail("checkout-1", "guest@example.com");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1" });
    expect(setCheckoutContact).toHaveBeenCalledWith("checkout-1", "session-a", "guest@example.com");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("maps a 422 from the Runtime API to a validation error", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutContact.mockResolvedValue({ status: 422, body: null });

    expect(await actions.setContactEmail("checkout-1", "nope")).toEqual({
      ok: false,
      reason: "validation",
    });
  });
});

describe("requestShippingQuote — carries quotes on success", () => {
  it("returns the quoted methods on success", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    const quotes: readonly ShippingQuoteSummary[] = [
      { method: "rate-standard", name: "Standard", rateAmountMinor: 500 },
      { method: "rate-express", name: "Express", rateAmountMinor: 1500 },
    ];
    requestCheckoutShippingQuote.mockResolvedValue({ status: 200, body: { quotes } });

    const result = await actions.requestShippingQuote("checkout-1");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1", quotes });
  });
});

describe("completeCheckout", () => {
  it("sends the client's attempt key as the idempotency key and never clears the checkout-session cookie itself", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    cookieStore.set("morbeh_checkout_session", "checkout-1");
    completeCheckoutApi.mockResolvedValue({ status: 200, body: session({ orderRef: "order-1" }) });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1", cartCount: null });
    expect(completeCheckoutApi).toHaveBeenCalledWith("checkout-1", "session-a", KEY);
    expect(cookieDelete).not.toHaveBeenCalled();
    expect(cookieStore.get("morbeh_checkout_session")).toBe("checkout-1");
  });

  it("a successful completion neither revalidates /checkout nor writes any cookie (either one re-renders the page and flashes 'Pay now')", async () => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({ status: 200, body: session({ orderRef: "order-1" }) });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1", cartCount: null });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(cookieSet).not.toHaveBeenCalled();
    expect(cookieDelete).not.toHaveBeenCalled();
  });
});

describe("completeCheckout — a runtime that never answers (timeout → status 0)", () => {
  it("maps to the 'network' reason, the one the checkout shows as its localized error", async () => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({ status: 0, body: null });

    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "network",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("completeCheckout — attribution snapshot (Tracking P2-D8)", () => {
  const VISITOR = "0b9f4c1e-3d2a-4f55-8a77-1c2d3e4f5a6b";

  beforeEach(() => {
    requestHeaders = new Map();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({ status: 200, body: session({ orderRef: "order-1" }) });
  });

  it("sends what the server-side jar and headers carry, as the 5th argument", async () => {
    cookieStore.set("_mb_id", VISITOR);
    cookieStore.set("_fbp", "fb.1.1.2");
    requestHeaders.set("x-forwarded-for", "203.0.113.9");
    requestHeaders.set("user-agent", "Mozilla/5.0");

    await actions.completeCheckout("checkout-1", KEY);

    expect(completeCheckoutApi).toHaveBeenCalledWith("checkout-1", "session-a", KEY, undefined, {
      visitorId: VISITOR,
      ip: "203.0.113.9",
      userAgent: "Mozilla/5.0",
      cookies: { fbp: "fb.1.1.2" },
    });
  });

  it("keeps the signed-in customer's session id in the 4th position", async () => {
    cookieStore.set("_mb_id", VISITOR);
    cookieStore.set("morbeh-storefront-customer-session", "cust-1");

    await actions.completeCheckout("checkout-1", KEY);

    const call = completeCheckoutApi.mock.calls.at(-1) as unknown[];
    expect(call[3]).toBe("cust-1");
    expect(call[4]).toMatchObject({ visitorId: VISITOR });
  });

  it("takes nothing from the caller: extra arguments a hostile client sends change nothing", async () => {
    cookieStore.set("_mb_id", VISITOR);
    const hostile = { visitorId: "evil-visitor-id-0000", ip: "6.6.6.6", clickIds: [] };

    await (actions.completeCheckout as (...args: unknown[]) => Promise<unknown>)(
      "checkout-1",
      KEY,
      hostile,
      { tracking: hostile },
    );

    const sent = (completeCheckoutApi.mock.calls.at(-1) as unknown[])[4];
    expect(sent).toEqual({ visitorId: VISITOR });
    expect(JSON.stringify(sent)).not.toContain("evil");
    expect(JSON.stringify(sent)).not.toContain("6.6.6.6");
  });

  it("a request that carried nothing completes with the old three-argument call", async () => {
    await actions.completeCheckout("checkout-1", KEY);
    expect(completeCheckoutApi).toHaveBeenLastCalledWith("checkout-1", "session-a", KEY);
  });
});

describe("no action clears the checkout-session cookie any more", () => {
  it("clearCheckoutSession is gone: a cookie write in an action re-renders the page it was called from", () => {
    expect.hasAssertions();
    expect("clearCheckoutSession" in actions).toBe(false);
  });
});

describe("initiatePayment (WP-13 T13.6) — the COD / hosted-checkout divergence", () => {
  function opened(provider: string, clientHandle?: string, status = 201) {
    return {
      status,
      body: {
        checkoutSessionId: "checkout-1",
        provider,
        paymentIntentId: "pi-1",
        status: "created",
        ...(clientHandle !== undefined ? { clientHandle } : {}),
      },
    };
  }

  beforeEach(() => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
  });

  it("sends only the server-held sessionRef — never a provider or an amount", async () => {
    initiateCheckoutPayment.mockResolvedValue(opened("cod"));

    await actions.initiatePayment("checkout-1", PAY_KEY);

    expect(initiateCheckoutPayment).toHaveBeenCalledWith("checkout-1", "session-a", PAY_KEY);
  });

  it("cash on delivery has no hosted page: it goes to confirmation", async () => {
    initiateCheckoutPayment.mockResolvedValue(opened("cod"));

    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: true,
      next: "confirmation",
    });
  });

  it("a hosted-checkout method with an https handle redirects to exactly that handle", async () => {
    initiateCheckoutPayment.mockResolvedValue(
      opened("paymob", "https://accept.paymob.example/pay?token=t1"),
    );

    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: true,
      next: "redirect",
      url: "https://accept.paymob.example/pay?token=t1",
    });
  });

  it.each([
    [
      "no handle at all (a repeat call: the handle is returned once)",
      opened("paymob", undefined, 201),
    ],
    [
      "a handle that is not a URL (a Stripe client secret needs Stripe.js)",
      opened("stripe", "cs_test_123"),
    ],
    ["a non-https handle", opened("paymob", "javascript:alert(1)")],
    ["a plain http handle", opened("paymob", "http://accept.paymob.example/pay")],
  ])("fails closed when a redirect was required but there is %s", async (_label, response) => {
    initiateCheckoutPayment.mockResolvedValue(response);

    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: false,
      reason: "handoff",
    });
  });

  it("does not treat an unknown provider as offline — it needs a handle like any hosted method", async () => {
    initiateCheckoutPayment.mockResolvedValue(opened("mystery-pay"));

    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: false,
      reason: "handoff",
    });
  });

  it.each([
    [404, "ownership"],
    [409, "unavailable"],
    [422, "validation"],
    [500, "network"],
    [0, "network"],
  ] as const)("maps a %s from the Runtime API to %s", async (status, reason) => {
    initiateCheckoutPayment.mockResolvedValue({ status, body: null });

    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({ ok: false, reason });
  });
});

describe("completeCheckout — the attempt key and the in-flight answer", () => {
  beforeEach(() => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
  });

  it("rejects a key that is not a UUID before any runtime call", async () => {
    expect.hasAssertions();
    for (const bad of ["", "not-a-uuid", "0b0e6c5e-5d5b-4a58-8f3f", `${KEY} `, "'; drop table"]) {
      expect(await actions.completeCheckout("checkout-1", bad)).toEqual({
        ok: false,
        reason: "validation",
      });
    }
    expect(completeCheckoutApi).not.toHaveBeenCalled();
  });

  it("maps the transport's in-flight conflict to 'processing' - not unavailable, not a refusal", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: {
        code: "CONFLICT",
        message: "A request with this Idempotency-Key is already in flight",
        retryable: true,
        fields: [],
      },
    });

    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "processing",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("a 409 CONFLICT about anything else stays 'unavailable'", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: { code: "CONFLICT", message: "The session can no longer be modified" },
    });

    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("a timeout (status 0) and a 5xx are 'network': the outcome is unknown, the key stays valid", async () => {
    expect.hasAssertions();
    for (const status of [0, 502]) {
      completeCheckoutApi.mockResolvedValue({ status, body: null });
      expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
        ok: false,
        reason: "network",
      });
    }
  });
});

describe("checkCompletion — the read a retry makes before anything else", () => {
  it("reports an open checkout, a completed one with the cart count, and the failures", async () => {
    expect.hasAssertions();
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    getCheckoutSession.mockResolvedValueOnce({ status: 200, body: session() });
    expect(await actions.checkCompletion("checkout-1")).toEqual({ ok: true, completed: false });

    getCheckoutSession.mockResolvedValueOnce({
      status: 200,
      body: session({ orderRef: "order-1" }),
    });
    getCurrentCart.mockResolvedValue({ status: 200, body: { cart: null } });
    expect(await actions.checkCompletion("checkout-1")).toEqual({
      ok: true,
      completed: true,
      cartCount: 0,
    });

    getCheckoutSession.mockResolvedValueOnce({ status: 404, body: null });
    expect(await actions.checkCompletion("checkout-1")).toEqual({ ok: false, reason: "ownership" });
    getCheckoutSession.mockResolvedValueOnce({ status: 0, body: null });
    expect(await actions.checkCompletion("checkout-1")).toEqual({ ok: false, reason: "network" });
    expect(getCheckoutSession).toHaveBeenCalledWith("checkout-1", "session-a");
  });

  it("needs the guest session like every other action, and mutates nothing", async () => {
    expect.hasAssertions();
    expect(await actions.checkCompletion("checkout-1")).toEqual({ ok: false, reason: "ownership" });
    expect(getCheckoutSession).not.toHaveBeenCalled();
    expect(completeCheckoutApi).not.toHaveBeenCalled();
    expect(initiateCheckoutPayment).not.toHaveBeenCalled();
  });
});

describe("initiatePayment — the attempt key", () => {
  beforeEach(() => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
  });

  it("rejects a key that is not a UUID before any runtime call", async () => {
    expect.hasAssertions();
    expect(await actions.initiatePayment("checkout-1", "nope")).toEqual({
      ok: false,
      reason: "validation",
    });
    expect(initiateCheckoutPayment).not.toHaveBeenCalled();
  });

  it("maps the in-flight conflict to 'processing' so the retry waits instead of creating a payment", async () => {
    expect.hasAssertions();
    initiateCheckoutPayment.mockResolvedValue({
      status: 409,
      body: {
        code: "CONFLICT",
        message: "A request with this Idempotency-Key is already in flight",
      },
    });
    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: false,
      reason: "processing",
    });
  });

  it("a replayed answer carries the hosted handle, so the URL is usable again", async () => {
    expect.hasAssertions();
    initiateCheckoutPayment.mockResolvedValue({
      status: 200,
      body: {
        checkoutSessionId: "checkout-1",
        provider: "stripe",
        paymentIntentId: "pi-1",
        status: "requires_action",
        clientHandle: "https://pay.example/h/1",
      },
    });
    expect(await actions.initiatePayment("checkout-1", PAY_KEY)).toEqual({
      ok: true,
      next: "redirect",
      url: "https://pay.example/h/1",
    });
  });
});

describe("cart conflicts at checkout boundaries", () => {
  it.each(["CART_NOT_ACTIVE", "CART_CHANGED"])(
    "maps %s on start without writing the checkout cookie",
    async (code) => {
      cookieStore.set("morbeh-storefront-guest-session", "session-a");
      getCurrentCart.mockResolvedValue(cartResponse());
      startCheckoutApi.mockResolvedValue({ status: 409, body: { code } });
      expect(await actions.startCheckout("cart-1")).toEqual({ ok: false, reason: "cart-conflict" });
      expect(loadCheckoutItems).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    },
  );
  it.each(["CART_NOT_ACTIVE", "CART_CHANGED"])(
    "maps %s on items without writing the checkout cookie",
    async (code) => {
      cookieStore.set("morbeh-storefront-guest-session", "session-a");
      getCurrentCart.mockResolvedValue(cartResponse());
      startCheckoutApi.mockResolvedValue({ status: 201, body: session() });
      loadCheckoutItems.mockResolvedValue({ status: 409, body: { code } });
      expect(await actions.startCheckout("cart-1")).toEqual({ ok: false, reason: "cart-conflict" });
      expect(cookieSet).not.toHaveBeenCalled();
    },
  );
  it.each(["CART_NOT_ACTIVE", "CART_CHANGED"])(
    "maps %s on complete without reading cart count",
    async (code) => {
      cookieStore.set("morbeh-storefront-guest-session", "session-a");
      completeCheckoutApi.mockResolvedValue({ status: 409, body: { code } });
      expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
        ok: false,
        reason: "cart-conflict",
      });
      expect(getCurrentCart).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    },
  );
  it("does not change unrelated mutations for a cart conflict code", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue({ status: 409, body: { code: "CART_CHANGED" } });
    expect(await actions.setShippingAddress("checkout-1", address)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

describe("completeCheckout — structured stock issues", () => {
  const line = { productId: "p1", variantId: null, title: null, requested: 2, available: 0 };

  it.each([{ code: "OUT_OF_STOCK" }, { code: "BUSINESS_RULE", message: "OUT_OF_STOCK: short" }])(
    "maps complete valid lines for %o without leaking extra fields",
    async (envelope) => {
      cookieStore.set("morbeh-storefront-guest-session", "session-a");
      completeCheckoutApi.mockResolvedValue({
        status: 409,
        body: {
          ...envelope,
          lines: [
            { ...line, secret: "not exposed" },
            { productId: "p1", variantId: "v2", title: "Shirt", requested: 5, available: 3 },
          ],
        },
      });
      expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
        ok: false,
        reason: "out-of-stock",
        lines: [
          line,
          { productId: "p1", variantId: "v2", title: "Shirt", requested: 5, available: 3 },
        ],
      });
      expect(getCurrentCart).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    },
  );

  it.each([
    undefined,
    null,
    [],
    {},
    [null],
    [line, null],
    [line, "bad"],
    [{ ...line, productId: " " }],
    [{ ...line, productId: 1 }],
    [{ ...line, variantId: "" }],
    [{ ...line, variantId: "  " }],
    [{ ...line, variantId: 4 }],
    [{ ...line, title: undefined }],
    [{ ...line, title: 3 }],
    [{ ...line, requested: 1.5 }],
    [{ ...line, requested: Number.MAX_SAFE_INTEGER + 1 }],
    [{ ...line, available: -1 }],
    [{ ...line, available: 0.5 }],
    [{ ...line, available: 2 }],
    [{ ...line, requested: "2" }],
  ])("falls back to the exact generic result for invalid lines %#", async (lines) => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({ status: 409, body: { code: "OUT_OF_STOCK", lines } });
    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "out-of-stock",
    });
  });
});

describe("completeCheckout — out of stock (Plan 2B-3)", () => {
  it("maps a 409 whose message starts with OUT_OF_STOCK: to the out-of-stock reason", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: {
        code: "BUSINESS_RULE",
        message: 'OUT_OF_STOCK: insufficient stock for product "p1": requested 3, 1 available',
      },
    });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: false, reason: "out-of-stock" });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("keeps any other 409 as unavailable", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: {
        code: "BUSINESS_RULE",
        message: "Checkout session is completed and can no longer be modified",
      },
    });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("keeps a 409 with no readable body as unavailable", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({ status: 409, body: null });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: false, reason: "unavailable" });
  });

  it("also reads an OUT_OF_STOCK code (an invoice checkout's refusal)", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: { code: "OUT_OF_STOCK", message: "stock" },
    });

    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "out-of-stock",
    });
  });
});

describe("an invoice checkout's merchant-fixed terms (order operations Part 4)", () => {
  const locked = { status: 409, body: { code: "DRAFT_LOCKED", message: "DRAFT_LOCKED: fixed" } };

  it("maps a 409 DRAFT_LOCKED on any mutating step to its own reason", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue(locked);
    expect(await actions.setShippingAddress("checkout-1", address)).toEqual({
      ok: false,
      reason: "draft-locked",
    });
  });

  it("maps it on completion too", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue(locked);
    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "draft-locked",
    });
  });

  it("any other 409 stays 'unavailable'", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    setCheckoutShippingAddress.mockResolvedValue({ status: 409, body: { code: "DRAFT_BUSY" } });
    expect(await actions.setShippingAddress("checkout-1", address)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});

describe("completeCheckout — discounts changed", () => {
  it("maps a 409 whose message starts with DISCOUNTS_CHANGED: and revalidates the totals", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    completeCheckoutApi.mockResolvedValue({
      status: 409,
      body: {
        code: "BUSINESS_RULE",
        message: "DISCOUNTS_CHANGED: the discounts changed; review the new total",
      },
    });

    const result = await actions.completeCheckout("checkout-1", KEY);

    expect(result).toEqual({ ok: false, reason: "discounts-changed" });
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });
});

describe("recalculate — carries the fresh discount figures", () => {
  const totals = {
    subtotalMinor: 24000,
    shippingMinor: 500,
    taxMinor: 0,
    grandTotalMinor: 21100,
    discountMinor: 2400,
    shippingDiscountMinor: 500,
  };

  it("returns the order and shipping discounts the runtime just computed, and revalidates", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    recalculateCheckoutApi.mockResolvedValue({ status: 200, body: session({ totals }) });

    const result = await actions.recalculate("checkout-1");

    expect(result).toEqual({
      ok: true,
      checkoutSessionId: "checkout-1",
      discounts: { order: 2400, shipping: 500 },
    });
    expect(recalculateCheckoutApi).toHaveBeenCalledWith("checkout-1", "session-a");
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });

  it.each([
    ["no body", null],
    ["no totals", session()],
    ["totals without the discount figures", { totals: { ...totals, discountMinor: undefined } }],
    ["a non-numeric figure", { totals: { ...totals, shippingDiscountMinor: "500" } }],
  ])("returns null discounts for %s", async (_label, body) => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    recalculateCheckoutApi.mockResolvedValue({ status: 200, body });

    const result = await actions.recalculate("checkout-1");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1", discounts: null });
  });

  it("maps a failure status like every other action", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    recalculateCheckoutApi.mockResolvedValue({ status: 409, body: null });

    expect(await actions.recalculate("checkout-1")).toEqual({ ok: false, reason: "unavailable" });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("applyDiscountCode", () => {
  const rejection = (message: string) => ({
    status: 422,
    body: {
      code: "VALIDATION",
      message: "Discount code not applied",
      retryable: false,
      fields: [{ field: "code", message }],
      traceId: "t",
    },
  });

  it("applies the trimmed code with the server-held session and revalidates /checkout", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    applyCheckoutDiscountCode.mockResolvedValue({ status: 200, body: session() });

    const result = await actions.applyDiscountCode("checkout-1", "  SAVE10 ");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1" });
    expect(applyCheckoutDiscountCode).toHaveBeenCalledWith("checkout-1", "session-a", "SAVE10");
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });

  it("surfaces the runtime's rejection token on a 422 about the code field", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    applyCheckoutDiscountCode.mockResolvedValue(rejection("minimum_not_met"));

    const result = await actions.applyDiscountCode("checkout-1", "SAVE10");

    expect(result).toEqual({ ok: false, reason: "rejected", rejection: "minimum_not_met" });
  });

  it("revalidates /checkout on a rejection too: the runtime drops a re-entered code", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    applyCheckoutDiscountCode.mockResolvedValue(rejection("expired"));

    await actions.applyDiscountCode("checkout-1", "SAVE10");

    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });

  it("treats a 422 about another field, or with no readable envelope, as validation", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    applyCheckoutDiscountCode.mockResolvedValueOnce({
      status: 422,
      body: { fields: [{ field: "sessionRef", message: "Required" }] },
    });
    expect(await actions.applyDiscountCode("checkout-1", "SAVE10")).toEqual({
      ok: false,
      reason: "validation",
    });

    applyCheckoutDiscountCode.mockResolvedValueOnce({ status: 422, body: null });
    expect(await actions.applyDiscountCode("checkout-1", "SAVE10")).toEqual({
      ok: false,
      reason: "validation",
    });
  });

  it("a blank code is a validation error and never reaches the runtime", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");

    const result = await actions.applyDiscountCode("checkout-1", "   ");

    expect(result).toEqual({ ok: false, reason: "validation" });
    expect(applyCheckoutDiscountCode).not.toHaveBeenCalled();
  });

  it("requires an existing guest session", async () => {
    const result = await actions.applyDiscountCode("checkout-1", "SAVE10");

    expect(result).toEqual({ ok: false, reason: "ownership" });
    expect(applyCheckoutDiscountCode).not.toHaveBeenCalled();
  });

  it.each([
    [404, "ownership"],
    [409, "unavailable"],
    [500, "network"],
    [0, "network"],
  ])("maps a %i response to %s", async (status, reason) => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    applyCheckoutDiscountCode.mockResolvedValue({ status, body: null });

    expect(await actions.applyDiscountCode("checkout-1", "SAVE10")).toEqual({ ok: false, reason });
  });
});

describe("removeDiscountCode", () => {
  it("removes the code and revalidates /checkout", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    removeCheckoutDiscountCode.mockResolvedValue({ status: 200, body: session() });

    const result = await actions.removeDiscountCode("checkout-1", "SAVE10");

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-1" });
    expect(removeCheckoutDiscountCode).toHaveBeenCalledWith("checkout-1", "session-a", "SAVE10");
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });

  it("maps a 404 to ownership", async () => {
    cookieStore.set("morbeh-storefront-guest-session", "session-a");
    removeCheckoutDiscountCode.mockResolvedValue({ status: 404, body: null });

    expect(await actions.removeDiscountCode("checkout-1", "SAVE10")).toEqual({
      ok: false,
      reason: "ownership",
    });
  });

  it("requires an existing guest session", async () => {
    expect(await actions.removeDiscountCode("checkout-1", "SAVE10")).toEqual({
      ok: false,
      reason: "ownership",
    });
    expect(removeCheckoutDiscountCode).not.toHaveBeenCalled();
  });
});
