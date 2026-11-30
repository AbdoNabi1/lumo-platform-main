import { beforeEach, describe, expect, it, vi } from "vitest";

const CHECKOUT = "00000000-0000-4000-8000-000000000001";
const SESSION = "00000000-0000-4000-8000-000000000002";

const setCheckoutContact = vi.fn();
const setCheckoutBillingAddress = vi.fn();
const selectCheckoutPayment = vi.fn();
const requestCheckoutTax = vi.fn();
const recalculateCheckoutApi = vi.fn();
const setCheckoutShippingAddress = vi.fn();
const selectCheckoutShipping = vi.fn();
const removeCheckoutDiscountCode = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  setCheckoutContact: (...args: unknown[]) => setCheckoutContact(...args),
  setCheckoutBillingAddress: (...args: unknown[]) => setCheckoutBillingAddress(...args),
  selectCheckoutPayment: (...args: unknown[]) => selectCheckoutPayment(...args),
  requestCheckoutTax: (...args: unknown[]) => requestCheckoutTax(...args),
  recalculateCheckout: (...args: unknown[]) => recalculateCheckoutApi(...args),
  setCheckoutShippingAddress: (...args: unknown[]) => setCheckoutShippingAddress(...args),
  selectCheckoutShipping: (...args: unknown[]) => selectCheckoutShipping(...args),
  removeCheckoutDiscountCode: (...args: unknown[]) => removeCheckoutDiscountCode(...args),
}));

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

let cookieStore = new Map<string, string>();
const cookieSet = vi.fn((name: string, value: string) => {
  cookieStore.set(name, value);
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStore.get(name);
      return value === undefined ? undefined : { value };
    },
    set: cookieSet,
  }),
  headers: async () => ({ get: () => null }),
}));

const actions = await import("./actions");

const address = { line1: "1 Main St", city: "Springfield", postalCode: "00000", country: "US" };
const okBody = { id: CHECKOUT, totals: null };

beforeEach(() => {
  vi.clearAllMocks();
  cookieStore = new Map([["morbeh-storefront-guest-session", SESSION]]);
  for (const mock of [
    setCheckoutContact,
    setCheckoutBillingAddress,
    selectCheckoutPayment,
    requestCheckoutTax,
    recalculateCheckoutApi,
    setCheckoutShippingAddress,
    selectCheckoutShipping,
    removeCheckoutDiscountCode,
  ]) {
    mock.mockResolvedValue({ status: 200, body: okBody });
  }
});

describe("the intermediate preparation steps do not re-render /checkout", () => {
  it.each([
    [
      "setContactEmail",
      () => actions.setContactEmail(CHECKOUT, "guest@example.com"),
      setCheckoutContact,
    ],
    [
      "setBillingAddress",
      () => actions.setBillingAddress(CHECKOUT, address),
      setCheckoutBillingAddress,
    ],
    ["selectPayment", () => actions.selectPayment(CHECKOUT, "cod", "cod"), selectCheckoutPayment],
    ["requestTax", () => actions.requestTax(CHECKOUT), requestCheckoutTax],
  ] as const)(
    "%s calls the runtime with the server-held session, answers ok, and neither revalidates nor writes a cookie",
    async (_name, call, api) => {
      expect.hasAssertions();
      expect(await call()).toEqual({ ok: true, checkoutSessionId: CHECKOUT });
      expect(api).toHaveBeenCalledTimes(1);
      expect(api.mock.calls[0]?.[1]).toBe(SESSION);
      expect(revalidatePath).not.toHaveBeenCalled();
      expect(cookieSet).not.toHaveBeenCalled();
    },
  );

  it.each([
    [404, "ownership"],
    [422, "validation"],
    [500, "network"],
  ] as const)("a %s on the contact step is still the %s reason", async (status, reason) => {
    expect.hasAssertions();
    setCheckoutContact.mockResolvedValue({ status, body: null });
    expect(await actions.setContactEmail(CHECKOUT, "guest@example.com")).toEqual({
      ok: false,
      reason,
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("the marketing answer still rides along on the contact step", async () => {
    expect.hasAssertions();
    await actions.setContactEmail(CHECKOUT, "guest@example.com", true);
    expect(setCheckoutContact).toHaveBeenCalledWith(CHECKOUT, SESSION, "guest@example.com", true);
  });

  it("every one of them still requires the guest session: no cookie means no runtime call", async () => {
    expect.hasAssertions();
    cookieStore = new Map();
    expect(await actions.setContactEmail(CHECKOUT, "guest@example.com")).toEqual({
      ok: false,
      reason: "ownership",
    });
    expect(await actions.requestTax(CHECKOUT)).toEqual({ ok: false, reason: "ownership" });
    expect(setCheckoutContact).not.toHaveBeenCalled();
    expect(requestCheckoutTax).not.toHaveBeenCalled();
  });
});

describe("the steps whose result changes what the shopper sees still refresh /checkout", () => {
  it("recalculate (fresh totals) revalidates", async () => {
    expect.hasAssertions();
    expect((await actions.recalculate(CHECKOUT)).ok).toBe(true);
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });

  it("the shipping address, the shipping method and a removed discount code revalidate", async () => {
    expect.hasAssertions();
    await actions.setShippingAddress(CHECKOUT, address);
    await actions.selectShipping(CHECKOUT, "standard");
    await actions.removeDiscountCode(CHECKOUT, "SAVE10");
    expect(revalidatePath).toHaveBeenCalledTimes(3);
    expect(revalidatePath).toHaveBeenCalledWith("/checkout");
  });
});
