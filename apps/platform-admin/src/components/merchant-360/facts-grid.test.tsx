import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FactReason, PlatformMerchantFacts } from "@/lib/api/platform";
import type * as FormatModule from "@/lib/format";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { FACTS } from "@/test/merchant-360-fixture";
import { FactsGrid } from "./facts-grid";

const mocks = vi.hoisted(() => ({ formatNumber: vi.fn() }));

// Records every (locale, value) the grid formats, then delegates to the real formatter.
vi.mock("@/lib/format", async (importOriginal) => {
  const actual = await importOriginal<typeof FormatModule>();
  mocks.formatNumber.mockImplementation(actual.formatNumber);
  return { ...actual, formatNumber: mocks.formatNumber };
});

beforeEach(() => {
  expect.hasAssertions();
  mocks.formatNumber.mockClear();
});

const FACT_KEYS = Object.keys(FACTS) as (keyof PlatformMerchantFacts)[];

/** A standalone zero (Latin or Arabic-Indic): a figure that must never stand in for a missing value. */
const STANDALONE_ZERO = /(^|[^0-9٠-٩])[0٠]([^0-9٠-٩]|$)/;

function failed(reason: FactReason = "read_failed") {
  return { status: "unavailable" as const, reason };
}

function allUnavailable(reason: FactReason = "read_failed"): PlatformMerchantFacts {
  return Object.fromEntries(FACT_KEYS.map((key) => [key, failed(reason)])) as never;
}

function cell(key: keyof PlatformMerchantFacts): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-fact="${key}"]`);
  if (element === null) throw new Error(`no cell for ${key}`);
  return element;
}

describe("FactsGrid ok values", () => {
  it("renders a labelled cell for each of the 14 facts", () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(document.querySelectorAll("[data-fact]")).toHaveLength(14);
    for (const key of FACT_KEYS) {
      expect(cell(key), key).toHaveTextContent(en.merchant360.fact[key].label);
    }
  });

  it('labels orders "Orders placed (all time, includes cancelled)" verbatim', () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(screen.getByText("Orders placed (all time, includes cancelled)")).toBeVisible();
  });

  it('labels payment methods "Payment methods enabled (not verified)" verbatim', () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(screen.getByText("Payment methods enabled (not verified)")).toBeVisible();
    expect(screen.getByText("Carriers enabled (not verified)")).toBeVisible();
  });

  it("shows each ok value", () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(cell("currency")).toHaveTextContent("EGP");
    expect(cell("timezone")).toHaveTextContent("Africa/Cairo");
    expect(cell("siteType")).toHaveTextContent(en.merchant360.fact.siteType.store);
    expect(cell("staffCount")).toHaveTextContent("3");
    expect(cell("ordersPlaced")).toHaveTextContent("42");
    expect(cell("productCount")).toHaveTextContent("17");
    expect(cell("customerCount")).toHaveTextContent("120");
    expect(cell("shippingZoneCount")).toHaveTextContent("2");
    expect(cell("themePublished")).toHaveTextContent(en.merchant360.yes);
    expect(cell("customDomainVerified")).toHaveTextContent(en.merchant360.yes);
    expect(within(cell("enabledPaymentMethods")).getByText("cod")).toBeVisible();
    expect(within(cell("enabledPaymentMethods")).getByText("card")).toBeVisible();
    expect(within(cell("enabledCarriers")).getByText("bosta")).toBeVisible();
  });

  it("shows dates in UTC with the UTC suffix", () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(cell("lastStaffSignInAt")).toHaveTextContent("Dec 5, 2026, 9:30 AM UTC");
    expect(cell("lastOrderAt")).toHaveTextContent("Dec 6, 2026, 6:45 PM UTC");
  });

  it("shows a real zero as 0 (a merchant with 0 products really has 0)", () => {
    render(
      <FactsGrid
        facts={{ ...FACTS, productCount: { status: "ok", value: 0 } }}
        locale="en"
        t={en}
      />,
    );
    expect(cell("productCount").textContent).toMatch(STANDALONE_ZERO);
  });

  it("shows ok false as No, not as a missing value", () => {
    render(
      <FactsGrid
        facts={{ ...FACTS, themePublished: { status: "ok", value: false } }}
        locale="en"
        t={en}
      />,
    );
    expect(cell("themePublished")).toHaveTextContent(en.merchant360.no);
    expect(cell("themePublished")).not.toHaveTextContent(en.states.unavailable.label);
  });

  it("formats numbers through formatNumber with the page locale", () => {
    render(<FactsGrid facts={FACTS} locale="ar" t={ar} />);
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls).toEqual(
      expect.arrayContaining([
        ["ar", 3],
        ["ar", 42],
        ["ar", 17],
        ["ar", 120],
        ["ar", 2],
      ]),
    );
    expect(calls.every(([locale]) => locale === "ar")).toBe(true);
    expect(cell("customerCount")).toHaveTextContent(formatNumber("ar", 120));
  });

  it("puts currency and time zone codes inside <bdi dir=auto>", () => {
    render(<FactsGrid facts={FACTS} locale="en" t={en} />);
    expect(screen.getByText("EGP").closest("bdi")).toHaveAttribute("dir", "auto");
    expect(screen.getByText("Africa/Cairo").closest("bdi")).toHaveAttribute("dir", "auto");
  });
});

describe("FactsGrid ok but empty", () => {
  const nothing: PlatformMerchantFacts = {
    ...FACTS,
    lastStaffSignInAt: { status: "ok", value: null },
    lastOrderAt: { status: "ok", value: null },
    ordersPlaced: { status: "ok", value: 0 },
    enabledPaymentMethods: { status: "ok", value: [] },
    enabledCarriers: { status: "ok", value: [] },
  };

  it("a null last order is 'No orders yet'", () => {
    render(<FactsGrid facts={nothing} locale="en" t={en} />);
    expect(cell("lastOrderAt")).toHaveTextContent("No orders yet");
  });

  it("a null last sign-in is 'Unknown — no sign-in record found', never 'Never'", () => {
    render(<FactsGrid facts={nothing} locale="en" t={en} />);
    expect(cell("lastStaffSignInAt")).toHaveTextContent("Unknown");
    expect(cell("lastStaffSignInAt")).toHaveTextContent("no sign-in record found");
    expect(cell("lastStaffSignInAt")).not.toHaveTextContent(/never/i);
  });

  it("an empty enabled list says None enabled", () => {
    render(<FactsGrid facts={nothing} locale="en" t={en} />);
    expect(cell("enabledPaymentMethods")).toHaveTextContent("None enabled");
    expect(cell("enabledCarriers")).toHaveTextContent("None enabled");
  });

  it("renders the Arabic empty texts", () => {
    render(<FactsGrid facts={nothing} locale="ar" t={ar} />);
    expect(cell("lastOrderAt")).toHaveTextContent(ar.merchant360.fact.lastOrderAt.empty);
    expect(cell("enabledPaymentMethods")).toHaveTextContent(
      ar.merchant360.fact.enabledPaymentMethods.empty,
    );
  });
});

const REASONS: readonly FactReason[] = ["read_failed", "not_configured", "not_tracked"];

/** C7.5: each fact reason maps to exactly one shared label; not_tracked reads as "unknown". */
function reasonLabelOf(reason: FactReason, t: typeof en | typeof ar): string {
  const labels = t.states.unavailable;
  if (reason === "read_failed") return labels.readFailed;
  if (reason === "not_configured") return labels.notConfigured;
  return labels.unknown;
}

describe("FactsGrid unavailable", () => {
  it.each(REASONS.flatMap((reason) => [[reason, "en", en] as const, [reason, "ar", ar] as const]))(
    "every fact with reason %s shows Not available and exactly its mapped reason (%s)",
    (reason, locale, t) => {
      render(<FactsGrid facts={allUnavailable(reason)} locale={locale} t={t} />);
      const reasonLabel = reasonLabelOf(reason, t);
      const otherLabels = REASONS.filter((other) => other !== reason).map((other) =>
        reasonLabelOf(other, t),
      );
      for (const key of FACT_KEYS) {
        const where = `${locale} ${key} ${reason}`;
        const value = cell(key).querySelector("dd");
        expect(value, where).not.toBeNull();
        expect(value, where).toHaveTextContent(t.states.unavailable.label);
        expect(value, where).toHaveTextContent(reasonLabel);
        expect(value?.querySelector("[title]"), where).toHaveAttribute("title", reasonLabel);
        expect(value?.querySelector(".sr-only"), where).toHaveTextContent(reasonLabel);
        for (const other of otherLabels) {
          expect(value, where).not.toHaveTextContent(other);
        }
      }
    },
  );

  it("shows no standalone digit zero anywhere when every fact is unavailable", () => {
    const { container } = render(<FactsGrid facts={allUnavailable()} locale="en" t={en} />);
    expect(container.textContent).not.toMatch(STANDALONE_ZERO);
    expect(container.textContent).not.toMatch(/[0-9]/);
  });

  it("shows no empty-state wording for a failed read (no 'No orders yet', no 'None enabled')", () => {
    const { container } = render(<FactsGrid facts={allUnavailable()} locale="en" t={en} />);
    expect(container).not.toHaveTextContent("No orders yet");
    expect(container).not.toHaveTextContent("None enabled");
    expect(container).not.toHaveTextContent(/no sign-in record/i);
  });

  it("one unavailable fact leaves its neighbours intact", () => {
    render(<FactsGrid facts={{ ...FACTS, productCount: failed() }} locale="en" t={en} />);
    expect(cell("productCount")).toHaveTextContent(en.states.unavailable.label);
    expect(cell("customerCount")).toHaveTextContent("120");
    expect(cell("ordersPlaced")).toHaveTextContent("42");
  });
});
