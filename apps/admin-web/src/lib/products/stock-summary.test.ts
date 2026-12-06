import { beforeEach, describe, expect, it } from "vitest";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { stockSummaryLabel } from "./stock-summary";

beforeEach(() => {
  expect.hasAssertions();
});

type Fixture = Parameters<typeof stockSummaryLabel>[0];

const product = (overrides: Partial<Fixture>): Fixture => ({
  variantCount: 3,
  trackedVariantCount: 3,
  stockAvailable: 42,
  ...overrides,
});

describe("stockSummaryLabel (Shopify inventory column strings, W3a-D1)", () => {
  it("{3,42} → '42 in stock for 3 variants'", () => {
    expect(stockSummaryLabel(product({}), en, "en")).toEqual({
      text: "42 in stock for 3 variants",
      tone: "default",
    });
  });

  it("{1,1} on a product with more variants → '1 in stock for 1 variant'", () => {
    expect(
      stockSummaryLabel(
        product({ variantCount: 2, trackedVariantCount: 1, stockAvailable: 1 }),
        en,
        "en",
      ).text,
    ).toBe("1 in stock for 1 variant");
  });

  it("a one-variant product reads plainly: '12 in stock'", () => {
    expect(
      stockSummaryLabel(
        product({ variantCount: 1, trackedVariantCount: 1, stockAvailable: 12 }),
        en,
        "en",
      ),
    ).toEqual({ text: "12 in stock", tone: "default" });
  });

  it("{0,null} → 'Inventory not tracked' (muted)", () => {
    expect(
      stockSummaryLabel(product({ trackedVariantCount: 0, stockAvailable: null }), en, "en"),
    ).toEqual({ text: "Inventory not tracked", tone: "muted" });
  });

  it("{2,0} → '0 in stock for 2 variants' in the critical tone", () => {
    expect(
      stockSummaryLabel(
        product({ variantCount: 2, trackedVariantCount: 2, stockAvailable: 0 }),
        en,
        "en",
      ),
    ).toEqual({ text: "0 in stock for 2 variants", tone: "critical" });
  });

  it("a one-variant product with nothing left is '0 in stock' in the critical tone", () => {
    expect(
      stockSummaryLabel(
        product({ variantCount: 1, trackedVariantCount: 1, stockAvailable: 0 }),
        en,
        "en",
      ),
    ).toEqual({ text: "0 in stock", tone: "critical" });
  });

  it("{null,null} (redacted for a viewer without inventory:read) → '—', never 0", () => {
    const summary = stockSummaryLabel(
      product({ trackedVariantCount: null, stockAvailable: null }),
      en,
      "en",
    );
    expect(summary).toEqual({ text: "—", tone: "muted" });
    expect(summary.text).not.toContain("0");
  });

  it("tracked variants with a missing total is also '—' rather than an invented number", () => {
    expect(stockSummaryLabel(product({ stockAvailable: null }), en, "en").text).toBe("—");
  });

  it("ar uses Intl.PluralRules('ar') and the locale's own digits (formatNumber, as everywhere else)", () => {
    // Arabic-Indic digits where the runtime's ICU defaults `ar` to them (CI Node does; formatNumber decides).
    const digits = (value: number) => formatNumber("ar", value);
    const forVariants = (variants: number, stock: number) =>
      stockSummaryLabel(
        product({
          variantCount: variants + 1,
          trackedVariantCount: variants,
          stockAvailable: stock,
        }),
        ar,
        "ar",
      ).text;
    expect(forVariants(1, 5)).toBe(`${digits(5)} في المخزون لمتغير واحد`);
    expect(forVariants(2, 5)).toBe(`${digits(5)} في المخزون لمتغيرين`);
    expect(forVariants(3, 42)).toBe(`${digits(42)} في المخزون لـ ${digits(3)} متغيرات`);
    expect(forVariants(11, 42)).toBe(`${digits(42)} في المخزون لـ ${digits(11)} متغير`);
    expect(forVariants(100, 7)).toBe(`${digits(7)} في المخزون لـ ${digits(100)} متغير`);
    expect(
      stockSummaryLabel(
        product({ variantCount: 1, trackedVariantCount: 1, stockAvailable: 12 }),
        ar,
        "ar",
      ).text,
    ).toBe(`${digits(12)} في المخزون`);
  });
});
