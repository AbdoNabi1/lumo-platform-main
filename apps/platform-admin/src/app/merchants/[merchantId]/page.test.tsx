import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "@/lib/api/client";
import type { PlatformMerchant360, PlatformMerchantFacts } from "@/lib/api/platform";
import type * as FormatModule from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import {
  DOMAINS,
  FACTS,
  MERCHANT_ID,
  merchant360,
  OWNER_EMAIL,
  SETUP_UNREADABLE,
  SETUP_ZERO_ORDERS,
} from "@/test/merchant-360-fixture";
import MerchantPage from "./page";

const mocks = vi.hoisted(() => ({
  locale: undefined as string | undefined,
  getMerchant360: vi.fn(),
  refresh: vi.fn(),
  formatNumber: vi.fn(),
}));

// Records every (locale, value) the page formats, then delegates to the real formatter.
vi.mock("@/lib/format", async (importOriginal) => {
  const actual = await importOriginal<typeof FormatModule>();
  mocks.formatNumber.mockImplementation(actual.formatNumber);
  return { ...actual, formatNumber: mocks.formatNumber };
});

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: () =>
    Promise.resolve({ name: "Staff User", role: "Platform admin", initials: "ST" }),
}));
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) =>
        name === "morbeh-locale" && mocks.locale !== undefined
          ? { name, value: mocks.locale }
          : undefined,
    }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    prefetch: vi.fn(),
    refresh: mocks.refresh,
  }),
  usePathname: () => `/merchants/${MERCHANT_ID}`,
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/link", () => import("@/test/next-link-mock"));
vi.mock("@/lib/api/platform", () => ({ getMerchant360: mocks.getMerchant360 }));

function respond(result: ApiResult<PlatformMerchant360>): void {
  mocks.getMerchant360.mockResolvedValue(result);
}

function respondOk(overrides: Parameters<typeof merchant360>[0] = {}): void {
  respond({ outcome: "ok", data: merchant360(overrides) });
}

async function renderPage(merchantId: string = MERCHANT_ID) {
  const view = render(await MerchantPage({ params: Promise.resolve({ merchantId }) }));
  return { ...view, main: screen.getByRole("main") };
}

const ANY_DIGIT = /[0-9٠-٩]/;
/** A standalone zero (Latin or Arabic-Indic): never a stand-in for a missing value. */
const STANDALONE_ZERO = /(^|[^0-9٠-٩])[0٠]([^0-9٠-٩]|$)/;

function cell(key: keyof PlatformMerchantFacts): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-fact="${key}"]`);
  if (element === null) throw new Error(`no cell for ${key}`);
  return element;
}

function valueOf(key: keyof PlatformMerchantFacts): string {
  return cell(key).querySelector("dd")?.textContent ?? "";
}

beforeEach(() => {
  expect.hasAssertions();
  mocks.locale = undefined;
  mocks.getMerchant360.mockReset();
  mocks.refresh.mockReset();
  mocks.formatNumber.mockClear();
  respondOk();
});

afterEach(() => {
  mocks.formatNumber.mockClear();
});

describe("MerchantPage shell and read", () => {
  it("asks the API once for the merchant in the address", async () => {
    await renderPage();
    expect(mocks.getMerchant360).toHaveBeenCalledTimes(1);
    expect(mocks.getMerchant360).toHaveBeenCalledWith(MERCHANT_ID);
  });

  it("renders the merchant name as the h1 inside <bdi dir=auto>, with Merchants current", async () => {
    await renderPage();
    const heading = screen.getByRole("heading", { level: 1 });
    expect(within(heading).getByText("Alpha Store").closest("bdi")).toHaveAttribute("dir", "auto");
    expect(screen.getByRole("link", { name: en.nav.merchants })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("links back to the merchants list", async () => {
    await renderPage();
    expect(
      screen.getByRole("link", { name: new RegExp(en.merchant360.backToMerchants) }),
    ).toHaveAttribute("href", "/merchants");
  });

  it("uses the verified session user", async () => {
    await renderPage();
    expect(screen.getByRole("button", { name: en.topbar.account })).toHaveTextContent("ST");
  });

  it("renders the Arabic copy for the ar cookie", async () => {
    mocks.locale = "ar";
    await renderPage();
    expect(screen.getByRole("region", { name: ar.merchant360.profile.title })).toBeVisible();
    expect(screen.getByRole("region", { name: ar.merchant360.factsTitle })).toBeVisible();
    expect(screen.getByRole("region", { name: ar.merchant360.setup.title })).toBeVisible();
    expect(screen.getByRole("region", { name: ar.merchant360.domains.title })).toBeVisible();
  });
});

describe("MerchantPage with data", () => {
  it("shows the four sections: profile, store facts, setup progress and domains", async () => {
    await renderPage();
    for (const name of [
      en.merchant360.profile.title,
      en.merchant360.factsTitle,
      en.merchant360.setup.title,
      en.merchant360.domains.title,
    ]) {
      expect(screen.getByRole("region", { name })).toBeVisible();
    }
  });

  it("shows the account holder's email and no other email", async () => {
    const { main } = await renderPage();
    const emails = [...main.querySelectorAll("bdi")]
      .map((element) => element.textContent ?? "")
      .filter((text) => text.includes("@"));
    expect(emails).toEqual([OWNER_EMAIL]);
    expect((main.textContent ?? "").split("@")).toHaveLength(2);
  });

  it("puts merchant name, slug and every domain inside <bdi dir=auto>", async () => {
    const { main } = await renderPage();
    for (const text of ["alpha-store", ...DOMAINS.map((domain) => domain.host)]) {
      expect(within(main).getByText(text).closest("bdi"), text).toHaveAttribute("dir", "auto");
    }
    expect(within(main).getAllByText("Alpha Store").length).toBeGreaterThanOrEqual(1);
    for (const element of within(main).getAllByText("Alpha Store")) {
      expect(element.closest("bdi")).toHaveAttribute("dir", "auto");
    }
  });

  it("carries the two verbatim labels", async () => {
    await renderPage();
    expect(screen.getByText("Orders placed (all time, includes cancelled)")).toBeVisible();
    expect(screen.getByText("Payment methods enabled (not verified)")).toBeVisible();
  });

  it("marks the primary and verified domains in words", async () => {
    await renderPage();
    const domains = screen.getByRole("region", { name: en.merchant360.domains.title });
    expect(within(domains).getByText(en.merchant360.domains.primary)).toBeVisible();
    expect(within(domains).getAllByText(en.merchant360.domains.verified)).toHaveLength(2);
    expect(within(domains).getByText(en.merchant360.domains.notVerified)).toBeVisible();
  });

  it("shows setup as n of m with the unknown theme step listed as not tracked", async () => {
    await renderPage();
    const setup = screen.getByRole("region", { name: en.merchant360.setup.title });
    expect(setup).toHaveTextContent("5 of 5 steps done");
    const untracked = within(setup).getByRole("list", {
      name: en.merchant360.setup.notTrackedTitle,
    });
    expect(untracked).toHaveTextContent(en.merchant360.setup.step.theme);
  });

  it("never shows a revenue, health or churn figure", async () => {
    const { main } = await renderPage();
    expect(main.textContent).not.toMatch(/mrr|health|churn|revenue|sample|demo/i);
  });
});

describe("MerchantPage number formatting", () => {
  const expectedValues = [3, 42, 17, 120, 2, 5, 5].sort((a, b) => a - b);

  it("hands the ar locale and each raw DTO number to the formatter", async () => {
    // The ICU build may render `ar` and `en` identically, so output cannot show which locale the
    // page passed down: the spy on the formatter does.
    mocks.locale = "ar";
    await renderPage();
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls.every(([locale]) => locale === "ar")).toBe(true);
    expect(calls.map(([, value]) => Number(value)).sort((a, b) => a - b)).toEqual(expectedValues);
  });

  it("hands the en locale to the formatter when there is no locale cookie", async () => {
    await renderPage();
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls.every(([locale]) => locale === "en")).toBe(true);
    expect(calls.map(([, value]) => Number(value)).sort((a, b) => a - b)).toEqual(expectedValues);
  });
});

describe("MerchantPage honest facts", () => {
  const failedFact = { status: "unavailable", reason: "read_failed" } as const;
  const orderCounterFailed = {
    ordersPlaced: failedFact,
    lastOrderAt: failedFact,
  } satisfies Partial<PlatformMerchantFacts>;
  const setupWithoutOrders = {
    siteType: "store",
    done: 4,
    total: 4,
    steps: [
      { id: "product", state: "done", reason: null },
      { id: "shipping", state: "done", reason: null },
      { id: "payments", state: "done", reason: null },
      { id: "theme", state: "unknown", reason: "not_tracked" },
      { id: "domain", state: "done", reason: null },
      { id: "order", state: "unknown", reason: "read_failed" },
    ],
  } as const;

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)(
    "a failed order counter shows the read_failed label in both cells, never 'No orders yet' or 0 (%s)",
    async (locale, t) => {
      mocks.locale = locale;
      respondOk({ facts: orderCounterFailed, setup: setupWithoutOrders });
      await renderPage();
      for (const key of ["ordersPlaced", "lastOrderAt"] as const) {
        expect(cell(key), key).toHaveTextContent(t.states.unavailable.label);
        expect(cell(key), key).toHaveTextContent(t.states.unavailable.readFailed);
      }
      expect(screen.queryByText("No orders yet")).toBeNull();
      expect(screen.queryByText(t.merchant360.fact.lastOrderAt.empty)).toBeNull();
      expect(document.body).not.toHaveTextContent("No orders yet");
      expect(document.body).not.toHaveTextContent(t.merchant360.fact.lastOrderAt.empty);
      expect(valueOf("ordersPlaced")).not.toMatch(STANDALONE_ZERO);
      expect(cell("ordersPlaced").textContent).not.toMatch(STANDALONE_ZERO);
    },
  );

  it("a real zero-order merchant still says 'No orders yet' (that is a real answer)", async () => {
    respondOk({
      facts: {
        ordersPlaced: { status: "ok", value: 0 },
        lastOrderAt: { status: "ok", value: null },
      },
      setup: SETUP_ZERO_ORDERS,
    });
    await renderPage();
    expect(cell("lastOrderAt")).toHaveTextContent("No orders yet");
    expect(valueOf("ordersPlaced")).toMatch(STANDALONE_ZERO);
  });

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)(
    "every unavailable fact cell shows its reason label and no digit (%s)",
    async (locale, t) => {
      mocks.locale = locale;
      const facts = Object.fromEntries(
        Object.keys(FACTS).map((key) => [key, failedFact]),
      ) as unknown as PlatformMerchantFacts;
      respondOk({ facts, setup: SETUP_UNREADABLE });
      await renderPage();
      for (const key of Object.keys(FACTS) as (keyof PlatformMerchantFacts)[]) {
        expect(valueOf(key), key).toContain(t.states.unavailable.label);
        expect(valueOf(key), key).toContain(t.states.unavailable.readFailed);
        expect(valueOf(key), key).not.toMatch(ANY_DIGIT);
      }
    },
  );

  it("an unreadable domains list shows the unavailable label, not 'no domains'", async () => {
    respondOk({ domains: failedFact });
    await renderPage();
    const domains = screen.getByRole("region", { name: en.merchant360.domains.title });
    expect(domains).toHaveTextContent(en.states.unavailable.label);
    expect(domains).not.toHaveTextContent(en.merchant360.domains.empty);
  });

  it("an owner of null says there is no staff account on record", async () => {
    respondOk({ owner: null });
    const { main } = await renderPage();
    expect(main).toHaveTextContent(en.merchant360.profile.noOwner);
    expect(main.textContent).not.toContain("@");
  });
});

describe("MerchantPage outcomes", () => {
  it.each([
    ["a not-found answer", { outcome: "not_found" }],
    [
      "a 422 (a malformed id)",
      { outcome: "error", message: "bad", status: 422, code: "VALIDATION" },
    ],
  ] as const)("%s shows the not-found page", async (_name, result) => {
    respond(result);
    await expect(renderPage("a b")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(mocks.getMerchant360).toHaveBeenCalledWith("a b");
  });

  it.each(["en", "ar"] as const)(
    "PLATFORM_MODE_OFF shows the mode-off panel and no merchant data (%s)",
    async (locale) => {
      mocks.locale = locale;
      const t = locale === "en" ? en : ar;
      respond({
        outcome: "error",
        message: "Platform API responded with status 503",
        status: 503,
        code: "PLATFORM_MODE_OFF",
      });
      const { main } = await renderPage();
      expect(
        within(main).getByRole("heading", { level: 2, name: t.states.modeOff.title }),
      ).toBeVisible();
      expect(within(main).getByText(t.states.modeOff.body)).toBeInTheDocument();
      expect(main.textContent).not.toMatch(ANY_DIGIT);
      expect(within(main).queryByRole("region")).toBeNull();
      expect(within(main).queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["a 500", { outcome: "error", message: "boom", status: 500 }],
    ["a plain 503", { outcome: "error", message: "down", status: 503, code: "UNAVAILABLE" }],
    ["a network error", { outcome: "error", message: "offline" }],
    ["a bad response shape", { outcome: "error", message: "unexpected response shape" }],
  ] as const)(
    "%s shows the error panel with Try again and no merchant data",
    async (_name, result) => {
      respond(result);
      const { main } = await renderPage();
      expect(within(main).getByText(en.states.loadFailed)).toBeVisible();
      fireEvent.click(within(main).getByRole("button", { name: en.states.tryAgain }));
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
      expect(main.textContent).not.toMatch(ANY_DIGIT);
      expect(within(main).queryByRole("region")).toBeNull();
      expect(main).not.toHaveTextContent(OWNER_EMAIL);
    },
  );

  it.each([401, 403])("a %s shows the no-access panel and no merchant data", async (status) => {
    respond({ outcome: "unauthorized", status });
    const { main } = await renderPage();
    expect(within(main).getByText(en.states.unauthorized)).toBeVisible();
    expect(main.textContent).not.toMatch(ANY_DIGIT);
    expect(within(main).queryByRole("button", { name: en.states.tryAgain })).toBeNull();
    expect(within(main).queryByRole("region")).toBeNull();
  });

  it("shows the Arabic error copy for the ar cookie", async () => {
    mocks.locale = "ar";
    respond({ outcome: "error", message: "boom", status: 500 });
    const { main } = await renderPage();
    expect(within(main).getByText(ar.states.loadFailed)).toBeVisible();
    expect(within(main).getByRole("button", { name: ar.states.tryAgain })).toBeVisible();
  });
});
