import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { en } from "@/messages/en";
import { formatCurrency } from "@/lib/format";
import type { CheckoutSessionItemSummary } from "@/lib/runtime-api";
import { OrderSummaryLines, OrderSummaryTotal, SummaryRow } from "./order-summary";

const items: readonly CheckoutSessionItemSummary[] = [
  {
    productId: "p-1",
    variantId: "v-1",
    title: "Linen throw",
    variantTitle: "Sand / Large",
    quantity: 2,
    unitPriceAmountMinor: 12000,
    imageUrl: "https://cdn.example.com/throw.jpg",
  },
  {
    productId: "p-2",
    variantId: null,
    title: null,
    variantTitle: null,
    quantity: 1,
    unitPriceAmountMinor: 500,
    imageUrl: null,
  },
];

const money = (minor: number): string => formatCurrency("en", minor, "EGP").replace(/\u00a0/g, " ");

describe("OrderSummaryLines", () => {
  it("lists each line with its picture, quantity badge, title, variant and line price", () => {
    expect.hasAssertions();
    render(<OrderSummaryLines items={items} currency="EGP" locale="en" t={en} />);

    const line = screen.getByText("Linen throw").closest("li") as HTMLElement;
    expect(within(line).getByAltText("Linen throw")).toHaveAttribute(
      "src",
      expect.stringContaining("throw.jpg"),
    );
    expect(within(line).getByLabelText(`${en.checkout.summary.quantity} 2`)).toHaveTextContent("2");
    expect(within(line).getByText("Sand / Large")).toBeInTheDocument();
    expect(within(line).getByText(money(24000))).toBeInTheDocument();
    // a line with no title falls back to its product id, as the checkout summary does
    expect(screen.getByText("p-2")).toBeInTheDocument();
  });

  it("does not isolate the text by default (the checkout markup is unchanged)", () => {
    expect.hasAssertions();
    const { container } = render(
      <OrderSummaryLines items={items} currency="EGP" locale="en" t={en} />,
    );

    expect(container.querySelectorAll("bdi")).toHaveLength(0);
    expect(screen.getByText("Linen throw").tagName).toBe("SPAN");
  });

  it("isolates every title and variant in <bdi dir=auto> when asked", () => {
    expect.hasAssertions();
    const { container } = render(
      <OrderSummaryLines items={items} currency="EGP" locale="en" t={en} isolate />,
    );

    const bdis = Array.from(container.querySelectorAll("bdi"));
    expect(bdis.map((b) => b.textContent)).toStrictEqual(["Linen throw", "Sand / Large", "p-2"]);
    for (const bdi of bdis) expect(bdi).toHaveAttribute("dir", "auto");
  });
});

describe("SummaryRow", () => {
  it("is a div holding a muted dt and a tabular dd, exactly as checkout draws it", () => {
    expect.hasAssertions();
    const { container } = render(
      <dl>
        <SummaryRow label="Shipping" value="Free" />
      </dl>,
    );

    const row = container.querySelector("dl > div") as HTMLElement;
    expect(row.querySelector(":scope > dt")).toHaveTextContent("Shipping");
    expect(row.querySelector(":scope > dt")).toHaveClass("text-muted-foreground");
    expect(row.querySelector(":scope > dd")).toHaveClass("tabular-nums");
  });

  it("a muted row draws its value small and muted instead of tabular", () => {
    expect.hasAssertions();
    const { container } = render(
      <dl>
        <SummaryRow label="Shipping" value="Enter shipping address" muted />
      </dl>,
    );

    const dd = container.querySelector("dl > div > dd") as HTMLElement;
    expect(dd).toHaveClass("text-muted-foreground", "text-xs");
    expect(dd).not.toHaveClass("tabular-nums");
  });
});

describe("OrderSummaryTotal", () => {
  it("shows the English EGP code once with text spacing and the correct amount", () => {
    expect.hasAssertions();
    const { container } = render(
      <dl>
        <OrderSummaryTotal label="Total" currency="EGP" locale="en" amountMinor={95000} />
      </dl>,
    );
    const dd = container.querySelector("dd") as HTMLElement;
    expect(dd.textContent?.replace(/\s/g, " ")).toBe("EGP 950.00");
    expect(within(dd).getByText("EGP")).toHaveClass("text-muted-foreground");
  });

  it.each([
    ["EGP", -95000, "EGP -950.00"],
    ["KWD", 950123, "KWD 950.123"],
  ] as const)(
    "formats %s minor amount %s without a duplicate code or sign gap",
    (currency, amountMinor, expected) => {
      expect.hasAssertions();
      const { container } = render(
        <dl>
          <OrderSummaryTotal
            label="Total"
            currency={currency}
            locale="en"
            amountMinor={amountMinor}
          />
        </dl>,
      );
      expect(container.querySelector("dd")!.textContent).toBe(expected);
    },
  );

  it("removes a suffix ISO and its spacing while preserving bidi controls", () => {
    expect.hasAssertions();
    const { container } = render(
      <dl>
        <OrderSummaryTotal label="Total" currency="CHF" locale="ar" amountMinor={-95000} />
      </dl>,
    );
    expect(container.querySelector("dd")!.textContent).toBe("CHF \u200f\u200e-950.00");
  });

  it.each([
    ["en", "USD", 95000],
    ["ar", "EGP", 95000],
    ["en", "JPY", 950],
  ] as const)(
    "preserves localized %s %s formatting for %s minor units",
    (locale, currency, amountMinor) => {
      expect.hasAssertions();
      const { container } = render(
        <dl>
          <OrderSummaryTotal
            label="Total"
            currency={currency}
            locale={locale}
            amountMinor={amountMinor}
          />
        </dl>,
      );
      const text = container.querySelector("dd")!.textContent!;
      const formatted = formatCurrency(locale, amountMinor, currency);
      expect(text).toBe(`${currency} ${formatted}`);
    },
  );

  it("draws the label, the muted currency code and the amount in one bordered row", () => {
    expect.hasAssertions();
    const { container } = render(
      <dl>
        <OrderSummaryTotal label="Total" currency="EGP" locale="en" amountMinor={26000} />
      </dl>,
    );

    const dt = container.querySelector("dl > div > dt") as HTMLElement;
    const dd = container.querySelector("dl > div > dd") as HTMLElement;
    expect(dt).toHaveTextContent("Total");
    expect(dd).toHaveTextContent(money(26000));
    expect(within(dd).getByText("EGP")).toHaveClass("text-muted-foreground");
  });
});
