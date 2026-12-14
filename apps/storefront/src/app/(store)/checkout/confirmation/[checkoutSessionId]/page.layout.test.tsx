import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { provinceName } from "@platform/regions";
import { en, type Dictionary } from "@/messages/en";
import { ar } from "@/messages/ar";
import { formatCurrency } from "@/lib/format";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";

/**
 * The Shopify-style thank-you page, end to end through the real page: structure (two columns,
 * the collapsed mobile summary, one DOM copy), the order of the blocks, the copy rules for each
 * contact combination (A9), the COD box, the help link and the policy links. The cart count and
 * stamp wiring lives in `page.cart-count.test.tsx`; the 24 older tests stay in `page.test.tsx`.
 */

const SESSION_ID = "3f2b8c1e-6a4d-4e1b-9c7a-2d5e8f0a1b34";
const OWNER = "guest-owner";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    }),
}));

const request = vi.hoisted(() => ({
  locale: "en" as "en" | "ar",
  policies: [] as readonly string[],
  shellFails: false,
}));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => request.locale,
  getPreviewToken: async () => null,
  getRequestShell: async () => {
    if (request.shellFails) throw new Error("shell down");
    return { footer: { policies: request.policies } };
  },
}));

vi.mock("@/app/(store)/checkout/actions", () => {
  throw new Error("the thank-you page must not import the checkout Server Actions");
});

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
const getCurrentCart = vi.hoisted(() => vi.fn(async () => ({ status: 200, body: { cart: null } })));
vi.mock("@/lib/runtime-api", () => ({ getCheckoutSession, getCurrentCart }));
const resolveCurrentCustomer = vi.hoisted(() => vi.fn());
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
      discountMinor: 0,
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
    discount: { codes: [], applied: [] },
    ...overrides,
  };
}

async function renderPage() {
  return render(await ThankYouPage({ params: Promise.resolve({ checkoutSessionId: SESSION_ID }) }));
}

function money(minor: number, locale: "en" | "ar" = "en"): string {
  return formatCurrency(locale, minor, "EGP").replace(/\u00a0/g, " ");
}

/** True when `a` comes before `b` in the document. */
function before(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

beforeEach(() => {
  request.locale = "en";
  request.policies = [];
  request.shellFails = false;
  jar.clear();
  jar.set("morbeh-storefront-guest-session", OWNER);
  order.summary = session();
  getCheckoutSession.mockClear();
  getCurrentCart.mockClear();
  resolveCurrentCustomer.mockReset().mockResolvedValue({ status: "signed-out" });
});

const c = en.checkout.confirmation;

describe("thank-you page: structure", () => {
  it("is two columns on large screens: a max-w-5xl main with the main column and a sticky aside", async () => {
    expect.hasAssertions();
    await renderPage();

    const main = screen.getByRole("main");
    expect(main).toHaveClass("max-w-5xl");
    const grid = main.querySelector(".grid") as HTMLElement;
    expect(grid.className).toContain("lg:grid-cols-[minmax(0,1fr)_380px]");
    const aside = screen.getByRole("complementary", { name: en.checkout.summary.title });
    expect(grid).toContainElement(aside);
    expect(aside).toHaveClass("lg:sticky");
    expect(aside).toHaveClass("bg-muted");
  });

  it("the summary is collapsed on small screens until its bar is pressed", async () => {
    expect.hasAssertions();
    await renderPage();

    const bar = screen.getByRole("button", { name: new RegExp(en.checkout.summary.title) });
    expect(bar).toHaveAttribute("aria-expanded", "false");
    expect(bar).toHaveTextContent(money(26000));
    fireEvent.click(bar);
    expect(bar).toHaveAttribute("aria-expanded", "true");
  });

  it("draws the order lines exactly once: the bar and the aside are one element", async () => {
    expect.hasAssertions();
    await renderPage();

    expect(screen.getAllByText("Linen throw")).toHaveLength(1);
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
    expect(
      screen.getAllByRole("button", { name: new RegExp(en.checkout.summary.title) }),
    ).toHaveLength(1);
  });

  it("the aside's subtotal counts the pieces: 'Subtotal · 2 items', then '· 1 item'", async () => {
    expect.hasAssertions();
    const { unmount } = await renderPage();
    expect(screen.getByText("Subtotal · 2 items")).toBeInTheDocument();
    unmount();

    order.summary = session({
      items: [{ ...session().items[0]!, quantity: 1 }],
    });
    await renderPage();
    expect(screen.getByText("Subtotal · 1 item")).toBeInTheDocument();
  });

  it("the total carries the currency code in a muted prefix", async () => {
    expect.hasAssertions();
    await renderPage();

    const aside = screen.getByRole("complementary");
    const totalRow = within(aside).getByText(c.total).parentElement as HTMLElement;
    expect(within(totalRow).getByText("EGP")).toHaveClass("text-muted-foreground");
    expect(totalRow).toHaveTextContent(money(26000));
  });

  it("puts the blocks in order: status, address, confirmed, updates, COD, customer info, footer, policies", async () => {
    expect.hasAssertions();
    request.policies = ["refund", "privacy", "terms", "contact"];
    await renderPage();

    const blocks = [
      screen.getByRole("heading", { level: 1 }),
      screen.getByText(c.deliveringTo),
      screen.getByText(c.confirmed),
      screen.getByText(c.updatesTitle),
      screen.getByText(`Pay ${money(26000)} in cash when your order arrives`),
      screen.getByText(c.contactInformation),
      screen.getByRole("link", { name: c.continueShopping }),
      screen.getByRole("navigation", { name: c.policiesLabel }),
    ];
    for (let i = 0; i < blocks.length - 1; i += 1) {
      expect(before(blocks[i]!, blocks[i + 1]!)).toBe(true);
    }
  });
});

describe("thank-you page: discount codes", () => {
  it("shows a noninteractive wrapping chip only for codes and keeps automatic titles and negative amounts", async () => {
    order.summary = session({
      discount: {
        codes: [],
        applied: [
          { title: "Sale", code: "SAVE", discountClass: "order", amountMinor: 300 },
          { title: "Automatic sale", code: null, discountClass: "order", amountMinor: 100 },
        ],
      },
    });
    await renderPage();
    const code = screen.getByText("SAVE");
    expect(code.tagName).toBe("BDI");
    expect(code).toHaveAttribute("dir", "auto");
    expect(code).toHaveClass("break-all");
    expect(code.closest("button, a, input")).toBeNull();
    expect(code.closest("div")).toHaveTextContent(`−${money(300)}`);
    expect(screen.getByText("Automatic sale")).not.toHaveClass("break-all");
  });
});

describe("thank-you page: governorate in full addresses", () => {
  it.each(["en", "ar"] as const)(
    "distinguishes shipping and billing by localized governorate in %s",
    async (locale) => {
      request.locale = locale;
      const address = session().shippingAddress!;
      order.summary = session({
        shippingAddress: address,
        billingAddress: { ...address, province: "EG-ALX" },
      });
      await renderPage();
      const blocks = document.querySelectorAll("address");
      expect(blocks).toHaveLength(2);
      expect(blocks[0]).toHaveTextContent(provinceName("EG-C", locale));
      expect(blocks[1]).toHaveTextContent(provinceName("EG-ALX", locale));
    },
  );
});

describe("thank-you page: the address card", () => {
  it("says where it is going: city and governorate, never the raw province code", async () => {
    expect.hasAssertions();
    const { container } = await renderPage();

    const card = screen.getByText(c.deliveringTo).closest("section") as HTMLElement;
    expect(card).toHaveTextContent("Cairo");
    expect(card).toHaveTextContent(provinceName("EG-C", "en"));
    expect(container.textContent).not.toContain("EG-C");
  });

  it("speaks Arabic with the Arabic governorate name", async () => {
    expect.hasAssertions();
    request.locale = "ar";
    await renderPage();

    const card = screen.getByText(ar.checkout.confirmation.deliveringTo).closest("section");
    expect(card).toHaveTextContent(provinceName("EG-C", "ar"));
  });

  it("is left out when the order has no shipping address", async () => {
    expect.hasAssertions();
    order.summary = session({ shippingAddress: null });
    await renderPage();

    expect(screen.queryByText(c.deliveringTo)).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
  });
});

type Copy = Dictionary["checkout"]["confirmation"];
const COMBINATIONS = [
  { name: "email and phone", email: "mona@example.com", phone: "01012345678" },
  { name: "email only", email: "mona@example.com", phone: undefined },
  { name: "phone only", email: null, phone: "01012345678" },
  { name: "blank phone and no email", email: null, phone: "   " },
  { name: "neither", email: null, phone: undefined },
] as const;

const LOCALES: readonly (readonly ["en" | "ar", Copy])[] = [
  ["en", en.checkout.confirmation],
  ["ar", ar.checkout.confirmation],
];

describe.each(LOCALES)("thank-you page: what we say about contact (%s)", (locale, copy) => {
  it.each(COMBINATIONS)("$name", async ({ email, phone }) => {
    expect.hasAssertions();
    request.locale = locale;
    const base = session();
    order.summary = session({
      contactEmail: email,
      shippingAddress: {
        ...(base.shippingAddress as NonNullable<typeof base.shippingAddress>),
        phone,
      },
    });
    const { container } = await renderPage();

    const nonBlankPhone = phone !== undefined && phone.trim() !== "";
    const phoneBody = copy.confirmedBodyPhone.replace("{phone}", "01012345678");

    // the box title is always there
    expect(screen.getByText(copy.confirmed)).toBeInTheDocument();
    // A9: the email text only with an email; the phone text only without one and for a real phone
    expect(screen.queryByText(copy.confirmedBodyEmail) !== null).toBe(email !== null);
    expect(container.textContent?.includes(phoneBody)).toBe(email === null && nonBlankPhone);
    // the updates box is email-dependent, and promises no delivery or timing
    expect(screen.queryByText(copy.updatesTitle) !== null).toBe(email !== null);
    expect(screen.queryByText(copy.updatesBody) !== null).toBe(email !== null);
    if (email === null && nonBlankPhone) {
      const box = screen.getByText(copy.confirmed).closest("section") as HTMLElement;
      expect(box).toHaveTextContent(phoneBody);
      expect(box.querySelector("bdi")).toHaveAttribute("dir", "ltr");
    }
  });
});

describe("thank-you page: A9 wording", () => {
  it("claims no timing and no delivery updates, in either language", () => {
    expect.hasAssertions();
    expect(en.checkout.confirmation.confirmedBodyEmail).toBe(
      "Check your email for your order confirmation.",
    );
    expect(en.checkout.confirmation.updatesBody).toBe("Check your email for shipping updates.");
    expect(ar.checkout.confirmation.confirmedBodyEmail).toBe("راجع إيميلك علشان تأكيد الطلب.");
    expect(ar.checkout.confirmation.updatesBody).toBe("تابع إيميلك علشان تحديثات الشحن.");
    for (const text of [
      en.checkout.confirmation.confirmedBodyEmail,
      en.checkout.confirmation.updatesBody,
    ]) {
      expect(text).not.toMatch(/moments|shortly|delivery|minutes/i);
    }
  });
});

describe("thank-you page: the cash on delivery box", () => {
  it("appears once for COD, with the total and the courier wording", async () => {
    expect.hasAssertions();
    await renderPage();

    expect(screen.getAllByText(/in cash when your order arrives/)).toHaveLength(1);
  });

  it("is absent for a card payment, and for a payment not chosen", async () => {
    expect.hasAssertions();
    order.summary = session({ selectedPaymentMethod: "stripe" });
    const { unmount } = await renderPage();
    expect(screen.queryByText(/in cash when your order arrives/)).toBeNull();
    unmount();

    order.summary = session({ selectedPaymentMethod: null });
    await renderPage();
    expect(screen.queryByText(/in cash when your order arrives/)).toBeNull();
  });

  it("the payment row of the customer card says 'Cash on delivery · total' for COD", async () => {
    expect.hasAssertions();
    await renderPage();

    const payment = screen.getByText(en.checkout.sections.payment).closest("section");
    expect(payment).toHaveTextContent(`${en.checkout.paymentMethod.cod} · ${money(26000)}`);
  });
});

describe("thank-you page: the customer information card", () => {
  it("calls an identical billing address 'Same as shipping address' instead of repeating it", async () => {
    expect.hasAssertions();
    const base = session();
    order.summary = session({ billingAddress: base.shippingAddress });
    await renderPage();

    const billing = screen.getByText(en.checkout.sections.billing).closest("section");
    expect(billing).toHaveTextContent(c.billingSameAsShipping);
    expect(billing).not.toHaveTextContent("12 Nile St");
  });

  it("prints a different billing address in full, isolated in <bdi dir=auto>", async () => {
    expect.hasAssertions();
    order.summary = session({
      billingAddress: {
        name: "Omar Ali",
        line1: "5 Corniche",
        city: "Alexandria",
        postalCode: "",
        country: "EG",
      },
    });
    await renderPage();

    const billing = screen
      .getByText(en.checkout.sections.billing)
      .closest("section") as HTMLElement;
    expect(billing).toHaveTextContent("5 Corniche");
    expect(billing).not.toHaveTextContent(c.billingSameAsShipping);
    for (const bdi of Array.from(billing.querySelectorAll("bdi"))) {
      expect(bdi).toHaveAttribute("dir", "auto");
    }
  });
});

describe("thank-you page: help and policy links", () => {
  it("links 'Contact us' to the contact policy page when the shop has one", async () => {
    expect.hasAssertions();
    request.policies = ["contact", "refund"];
    await renderPage();

    expect(screen.getByText(c.needHelp)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: c.contactUs })).toHaveAttribute(
      "href",
      "/policies/contact-information",
    );
  });

  it("hides the help row when there is no contact policy", async () => {
    expect.hasAssertions();
    request.policies = ["refund", "privacy"];
    await renderPage();

    expect(screen.queryByText(c.needHelp)).toBeNull();
    expect(screen.queryByRole("link", { name: c.contactUs })).toBeNull();
  });

  it("lists only the return, privacy and terms policies the shop has set, in order", async () => {
    expect.hasAssertions();
    request.policies = ["refund", "shipping", "terms", "contact"];
    await renderPage();

    const nav = screen.getByRole("navigation", { name: c.policiesLabel });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toStrictEqual([
      ["Refund policy", "/policies/refund-policy"],
      ["Terms of service", "/policies/terms-of-service"],
    ]);
  });

  it("shows no policy row at all when none is set, or when the shell cannot be read", async () => {
    expect.hasAssertions();
    request.policies = [];
    const first = await renderPage();
    expect(screen.queryByRole("navigation", { name: c.policiesLabel })).toBeNull();
    first.unmount();

    request.policies = ["refund"];
    request.shellFails = true;
    await renderPage();
    expect(screen.queryByRole("navigation", { name: c.policiesLabel })).toBeNull();
    // the receipt itself still renders
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Thank you, Mona!");
  });

  it("speaks Arabic: the policy titles and the help words are the Arabic ones", async () => {
    expect.hasAssertions();
    request.locale = "ar";
    request.policies = ["refund", "privacy", "terms", "contact"];
    await renderPage();

    const nav = screen.getByRole("navigation", { name: ar.checkout.confirmation.policiesLabel });
    expect(nav).toHaveTextContent("سياسة الاسترجاع");
    expect(nav).toHaveTextContent("سياسة الخصوصية");
    expect(nav).toHaveTextContent("شروط الخدمة");
    expect(
      screen.getByRole("link", { name: ar.checkout.confirmation.contactUs }),
    ).toBeInTheDocument();
    expect(screen.getByText(ar.checkout.confirmation.needHelp)).toBeInTheDocument();
  });

  it("offers the account link next to Continue shopping when signed in", async () => {
    expect.hasAssertions();
    resolveCurrentCustomer.mockResolvedValue({
      status: "signed-in",
      customer: { customerRef: "c-1", email: "mona@example.com", name: "Mona" },
    });
    await renderPage();

    expect(screen.getByRole("link", { name: c.viewAccount })).toHaveAttribute("href", "/account");
    expect(screen.getByRole("link", { name: c.continueShopping })).toHaveAttribute("href", "/");
  });
});
