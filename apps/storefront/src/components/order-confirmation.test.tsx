import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";
import { OrderConfirmation } from "./order-confirmation";

const session: CheckoutSessionSummary = {
  id: "00000000-0000-4000-8000-000000000001",
  status: "completed",
  currency: "EGP",
  items: [],
  totals: {
    subtotalMinor: 95000,
    shippingMinor: 0,
    taxMinor: 0,
    grandTotalMinor: 95000,
    taxIncluded: false,
    shippingName: null,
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
  selectedShippingMethod: null,
  selectedPaymentMethod: "cod",
  orderRef: "00000000-0000-4000-8000-000000000002",
  orderNumber: "1001",
  discount: { codes: [], applied: [] },
};

describe("receipt destination", () => {
  it.each([
    ["en", en, "  cAiRo  ", "cAiRo"],
    ["ar", ar, "  القاهرة  ", "القاهرة"],
  ] as const)(
    "deduplicates the %s overview without dropping the full address",
    (locale, t, city, expected) => {
      expect.hasAssertions();
      const shippingAddress = { ...session.shippingAddress!, city };
      const { container } = render(
        <OrderConfirmation
          session={{ ...session, shippingAddress }}
          t={t}
          locale={locale}
          signedIn={false}
        />,
      );
      const card = screen.getByText(t.checkout.confirmation.deliveringTo).closest("section")!;
      expect(card.querySelector("p")?.textContent).toBe(expected);
      expect(card.querySelectorAll('bdi[dir="auto"]')).toHaveLength(1);
      const address = container.querySelector("address")!;
      expect(address).toHaveTextContent("12 Nile St");
      expect(address).toHaveTextContent("11511");
      expect(address).toHaveTextContent(locale === "en" ? "Cairo" : "القاهرة");
      expect(container.textContent).not.toContain("EG-C");
    },
  );

  it.each([
    ["en", en, "Giza", "Giza, Cairo"],
    ["ar", ar, "الجيزة", "الجيزة، القاهرة"],
  ] as const)(
    "keeps distinct destinations and isolated parts in %s",
    (locale, t, city, expected) => {
      expect.hasAssertions();
      const shippingAddress = { ...session.shippingAddress!, city };
      const { container } = render(
        <OrderConfirmation
          session={{ ...session, shippingAddress }}
          t={t}
          locale={locale}
          signedIn={false}
        />,
      );
      const card = screen.getByText(t.checkout.confirmation.deliveringTo).closest("section")!;
      expect(card.querySelector("p")?.textContent).toBe(expected);
      expect(card.querySelectorAll('bdi[dir="auto"]')).toHaveLength(2);
      expect(container.querySelector("address")).toHaveTextContent(
        expected.split(locale === "ar" ? "، " : ", ")[1]!,
      );
      expect(container.textContent).not.toContain("EG-C");
    },
  );

  it("suppresses an unknown code and handles an empty city", () => {
    expect.hasAssertions();
    const shippingAddress = { ...session.shippingAddress!, city: "", province: "UNKNOWN-CODE" };
    const { container } = render(
      <OrderConfirmation
        session={{ ...session, shippingAddress }}
        t={en}
        locale="en"
        signedIn={false}
      />,
    );
    expect(screen.queryByText(en.checkout.confirmation.deliveringTo)).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("UNKNOWN-CODE");
    expect(container.querySelector("address")).toHaveTextContent("12 Nile St");
  });

  it("shows one spaced EGP code in the receipt mobile total", () => {
    expect.hasAssertions();
    render(<OrderConfirmation session={session} t={en} locale="en" signedIn={false} />);
    const bar = screen.getByRole("button", { name: new RegExp(en.checkout.summary.title) });
    expect(bar.textContent?.replace(/\s/g, " ")).toContain("EGP 950.00");
    expect(bar.textContent?.match(/EGP/g)).toHaveLength(1);
  });
});
