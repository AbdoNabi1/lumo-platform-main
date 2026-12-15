import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import { formatCurrency } from "@/lib/format";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";

const SESSION_ID = "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34";
const OWNER = "guest-owner";

// The REAL cookie behaviour: a plain jar the page can only READ. There is no set/delete on it, so a
// page that wrote a cookie (the bug: a Server Action deleting the checkout cookie on mount, which
// re-rendered the route without it) would throw here instead of passing.
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    }),
}));

const request = vi.hoisted(() => ({ token: null as string | null, locale: "en" as "en" | "ar" }));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => request.locale,
  getPreviewToken: async () => request.token,
  getRequestShell: async () => ({ footer: { policies: [] } }),
}));

// The thank-you page must not need any Server Action (those are what re-render the route).
vi.mock("@/app/(store)/checkout/actions", () => {
  throw new Error("the thank-you page must not import the checkout Server Actions");
});

// The runtime's ownership rule, as `requireOwnedSession` applies it: the session answers only to the
// guest cookie that owns it; anything else is the same 404 as an unknown id.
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
const resolveCurrentCustomer = vi.hoisted(() => vi.fn());
const getCurrentCart = vi.hoisted(() => vi.fn(async () => ({ status: 200, body: { cart: null } })));
vi.mock("@/lib/runtime-api", () => ({ getCheckoutSession, getCurrentCart }));
vi.mock("@/lib/customer-session", () => ({
  CUSTOMER_SESSION_COOKIE: "customer",
  resolveCurrentCustomer,
}));

const { default: ThankYouPage } = await import("./page");

function session(overrides: Partial<CheckoutSessionSummary> = {}): CheckoutSessionSummary {
  return {
    id: SESSION_ID,
    status: "completed",
    currency: "EGP",
    items: [
      {
        productId: "p-1",
        variantId: "v-1",
        title: "Linen throw",
        variantTitle: "Sand / Large",
        quantity: 2,
        unitPriceAmountMinor: 12000,
        imageUrl: "https://cdn.example.com/throw.jpg",
      },
    ],
    totals: {
      subtotalMinor: 24000,
      shippingMinor: 5000,
      taxMinor: 0,
      grandTotalMinor: 26000,
      taxIncluded: false,
      shippingName: "Standard delivery",
      discountMinor: 3000,
      shippingDiscountMinor: 0,
    },
    shippingAddress: {
      name: "Mona Hassan",
      phone: "01012345678",
      line1: "12 Nile St",
      line2: "Apt 4",
      city: "Cairo",
      postalCode: "11511",
      country: "EG",
      province: "EG-C",
    },
    billingAddress: null,
    contactEmail: "mona@example.com",
    selectedShippingMethod: "9d2f1c1e-0000-4000-8000-000000000001",
    selectedPaymentMethod: "cod",
    orderRef: "0b3f6c2e-1111-4222-8333-444455556666",
    orderNumber: "1001",
    discount: {
      codes: [],
      applied: [{ title: "Welcome", code: "WELCOME10", discountClass: "order", amountMinor: 3000 }],
    },
    ...overrides,
  };
}

async function renderPage(id = SESSION_ID) {
  const view = render(await ThankYouPage({ params: Promise.resolve({ checkoutSessionId: id }) }));
  return view;
}

function money(minor: number, locale: "en" | "ar" = "en"): string {
  // Intl puts a no-break space between the code and the digits; the page text is whitespace-normalised.
  return formatCurrency(locale, minor, "EGP").replace(/\u00a0/g, " ");
}

/** The totals row whose label starts with `label` (a `<dt>` in the totals list). */
function row(label: string): HTMLElement {
  const dt = Array.from(document.querySelectorAll("dl dt")).find((el) =>
    (el.textContent ?? "").startsWith(label),
  );
  if (dt === undefined || dt.parentElement === null) throw new Error(`no totals row "${label}"`);
  return dt.parentElement;
}

beforeEach(() => {
  request.token = null;
  request.locale = "en";
  jar.clear();
  jar.set("morbeh-storefront-guest-session", OWNER);
  jar.set("morbeh_checkout_session", SESSION_ID);
  order.summary = session();
  getCheckoutSession.mockClear();
  resolveCurrentCustomer.mockReset().mockResolvedValue({ status: "signed-out" });
});

describe("thank-you page: the Shopify layout", () => {
  it("greets by first name, shows the order number and that the order is confirmed", async () => {
    expect.hasAssertions();
    await renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Thank you, Mona!");
    expect(screen.getByText(/^Order #/)).toHaveTextContent("Order #1001");
    expect(screen.getByText(en.checkout.confirmation.confirmed)).toBeInTheDocument();
  });

  it("never prints the order's UUID as its number; with no number the line is left out", async () => {
    expect.hasAssertions();
    order.summary = session({ orderNumber: null });
    const { container } = await renderPage();

    expect(screen.queryByText(/^Order #/)).toBeNull();
    expect(container.textContent).not.toContain("0b3f6c2e");
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Thank you, Mona!");
  });

  it("falls back to a plain 'Thank you!' when no address carries a name", async () => {
    expect.hasAssertions();
    order.summary = session({
      shippingAddress: { line1: "1 Main", city: "Cairo", postalCode: "", country: "EG" },
    });
    await renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/^Thank you!$/);
  });

  it("lists each item with its picture, quantity badge and line price", async () => {
    expect.hasAssertions();
    await renderPage();

    const item = screen.getByText("Linen throw").closest("li") as HTMLElement;
    expect(within(item).getByAltText("Linen throw")).toHaveAttribute(
      "src",
      expect.stringContaining("throw.jpg"),
    );
    expect(within(item).getByLabelText(`${en.checkout.summary.quantity} 2`)).toHaveTextContent("2");
    expect(within(item).getByText("Sand / Large")).toBeInTheDocument();
    expect(within(item).getByText(money(24000))).toBeInTheDocument();
  });

  it("shows subtotal, the discount by its code, shipping with the rate's name, and the total", async () => {
    expect.hasAssertions();
    await renderPage();

    expect(row(en.checkout.summary.subtotal)).toHaveTextContent(money(24000));
    expect(row("WELCOME10")).toHaveTextContent(`−${money(3000)}`);
    expect(row(en.checkout.summary.shipping)).toHaveTextContent("Shipping (Standard delivery)");
    expect(row(en.checkout.summary.shipping)).toHaveTextContent(money(5000));
    expect(row(en.checkout.confirmation.total)).toHaveTextContent(money(26000));
  });

  it("shows free shipping, added tax and included tax the way checkout does", async () => {
    expect.hasAssertions();
    order.summary = session({
      totals: {
        subtotalMinor: 24000,
        shippingMinor: 0,
        taxMinor: 3360,
        grandTotalMinor: 27360,
        taxIncluded: false,
        shippingName: "Pickup",
        discountMinor: 0,
        shippingDiscountMinor: 0,
      },
      discount: { codes: [], applied: [] },
    });
    const { unmount } = await renderPage();
    expect(row(en.checkout.summary.shipping)).toHaveTextContent(en.checkout.summary.free);
    expect(row(en.checkout.summary.taxes)).toHaveTextContent(money(3360));
    unmount();

    order.summary = session({
      totals: {
        subtotalMinor: 24000,
        shippingMinor: 5000,
        taxMinor: 3360,
        grandTotalMinor: 29000,
        taxIncluded: true,
        shippingName: "Standard delivery",
        discountMinor: 0,
        shippingDiscountMinor: 0,
      },
      discount: { codes: [], applied: [] },
    });
    await renderPage();
    expect(screen.queryByText(en.checkout.summary.taxes)).toBeNull();
    expect(
      screen.getByText(en.checkout.summary.includingTaxes.replace("{tax}", money(3360))),
    ).toBeInTheDocument();
  });

  it("shows contact, the shipping address, the shipping method's NAME (never its id) and the payment", async () => {
    expect.hasAssertions();
    const { container } = await renderPage();

    const contact = screen
      .getByText(en.checkout.confirmation.contactInformation)
      .closest("section");
    expect(contact).toHaveTextContent("mona@example.com");
    expect(contact).toHaveTextContent("01012345678");
    const address = screen.getByText(en.checkout.confirmation.shippingAddress).closest("section");
    expect(address).toHaveTextContent("Mona Hassan");
    expect(address).toHaveTextContent("12 Nile St");
    expect(address).toHaveTextContent("Cairo 11511");
    expect(address).toHaveTextContent("Egypt");
    const method = screen.getByText(en.checkout.sections.shippingMethod).closest("section");
    expect(method).toHaveTextContent("Standard delivery");
    expect(container.textContent).not.toContain("9d2f1c1e");
    expect(screen.queryByText(en.checkout.sections.billing)).toBeNull();
  });

  it("wraps the names and address lines in <bdi dir=auto>", async () => {
    expect.hasAssertions();
    await renderPage();

    const address = screen.getByText(en.checkout.confirmation.shippingAddress).closest("section");
    const bdis = Array.from((address as HTMLElement).querySelectorAll("bdi"));
    expect(bdis.length).toBeGreaterThanOrEqual(4);
    for (const bdi of bdis) expect(bdi).toHaveAttribute("dir", "auto");
  });

  it("cash on delivery: says what is due in cash on arrival", async () => {
    expect.hasAssertions();
    await renderPage();

    const payment = screen.getByText(en.checkout.sections.payment).closest("section");
    expect(payment).toHaveTextContent(en.checkout.paymentMethod.cod);
    expect(
      screen.getByText(`Pay ${money(26000)} in cash when your order arrives`),
    ).toBeInTheDocument();
  });

  it("a card payment says nothing about cash", async () => {
    expect.hasAssertions();
    order.summary = session({ selectedPaymentMethod: "stripe" });
    await renderPage();

    expect(screen.queryByText(/in cash when your order arrives/)).toBeNull();
    expect(screen.getByText(en.checkout.paymentMethod.stripe)).toBeInTheDocument();
  });

  it("offers Continue shopping, and the account link only when signed in", async () => {
    expect.hasAssertions();
    const { unmount } = await renderPage();
    expect(
      screen.getByRole("link", { name: en.checkout.confirmation.continueShopping }),
    ).toHaveAttribute("href", "/");
    expect(screen.queryByRole("link", { name: en.checkout.confirmation.viewAccount })).toBeNull();
    unmount();

    resolveCurrentCustomer.mockResolvedValue({
      status: "signed-in",
      customer: { customerRef: "c-1", email: "mona@example.com", name: "Mona" },
    });
    await renderPage();
    expect(
      screen.getByRole("link", { name: en.checkout.confirmation.viewAccount }),
    ).toHaveAttribute("href", "/account");
  });

  it("speaks Egyptian Arabic from the Arabic dictionary", async () => {
    expect.hasAssertions();
    request.locale = "ar";
    await renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("شكراً يا Mona!");
    expect(screen.getByText(/^طلب رقم #/)).toHaveTextContent("طلب رقم #1001");
    expect(screen.getByText(ar.checkout.confirmation.confirmed)).toBeInTheDocument();
    expect(screen.getByText(/ادفع .* كاش للمندوب لما الطلب يوصلك/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: ar.checkout.confirmation.continueShopping }),
    ).toBeInTheDocument();
  });
});

describe("thank-you page: ownership and the cookie bug", () => {
  it("survives a reload after the checkout cookie is gone: the URL and the guest cookie are enough", async () => {
    expect.hasAssertions();
    const first = await renderPage();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Thank you, Mona!");
    first.unmount();

    // What the old clearing action did to the browser, then the shopper presses reload / Back.
    jar.delete("morbeh_checkout_session");
    await renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Thank you, Mona!");
    expect(screen.queryByText(en.checkout.confirmation.missingTitle)).toBeNull();
    expect(getCheckoutSession).toHaveBeenCalledTimes(2);
  });

  it("another shopper's id renders the not-found panel, and nothing of the order", async () => {
    expect.hasAssertions();
    jar.set("morbeh-storefront-guest-session", "guest-someone-else");
    const { container } = await renderPage();

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(container.textContent).not.toContain("1001");
    expect(container.textContent).not.toContain("Mona");
  });

  it("no guest cookie: the not-found panel, and the runtime is not asked", async () => {
    expect.hasAssertions();
    jar.delete("morbeh-storefront-guest-session");
    await renderPage();

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(getCheckoutSession).not.toHaveBeenCalled();
  });

  it("an id that is not a UUID is the same panel, without a network call", async () => {
    expect.hasAssertions();
    await renderPage("not-a-uuid");

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
    expect(getCheckoutSession).not.toHaveBeenCalled();
  });

  it("a session with no order yet is the same panel", async () => {
    expect.hasAssertions();
    order.summary = session({ orderRef: null, orderNumber: null });
    await renderPage();

    expect(screen.getByText(en.checkout.confirmation.missingTitle)).toBeInTheDocument();
  });

  it("preview: 'Not available in preview', and nothing is read", async () => {
    expect.hasAssertions();
    request.token = "tok";
    await renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(en.preview.unavailable);
    expect(getCheckoutSession).not.toHaveBeenCalled();
    expect(resolveCurrentCustomer).not.toHaveBeenCalled();
  });
});
