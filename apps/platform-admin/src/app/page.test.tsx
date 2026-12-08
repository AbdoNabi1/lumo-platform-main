import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "@/lib/api/client";
import type { PlatformMerchantRow, PlatformOverview } from "@/lib/api/platform";
import type * as FormatModule from "@/lib/format";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import OverviewPage from "./page";

const mocks = vi.hoisted(() => ({
  locale: undefined as string | undefined,
  getOverview: vi.fn(),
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
  usePathname: () => "/",
}));
vi.mock("next/link", () => import("@/test/next-link-mock"));
vi.mock("@/lib/api/platform", () => ({ getOverview: mocks.getOverview }));

function merchant(n: number, overrides: Partial<PlatformMerchantRow> = {}): PlatformMerchantRow {
  return {
    id: `00000000-0000-4000-8000-00000000000${n}`,
    slug: `store-${n}`,
    name: `Store ${n}`,
    status: "active",
    createdAt: `2026-12-0${n}T10:15:00.000Z`,
    ownerEmail: `owner${n}@test.example`,
    ...overrides,
  };
}

const OVERVIEW: PlatformOverview = {
  total: 1234,
  byStatus: { active: 1000, suspended: 200, cancelled: 34 },
  newest: [1, 2, 3, 4, 5].map((n) => merchant(n)),
};

function respond(result: ApiResult<PlatformOverview>): void {
  mocks.getOverview.mockResolvedValue(result);
}

async function renderPage() {
  const view = render(await OverviewPage());
  return { ...view, main: screen.getByRole("main") };
}

const ANY_DIGIT = /[0-9٠-٩]/;

beforeEach(() => {
  expect.hasAssertions();
  mocks.locale = undefined;
  mocks.getOverview.mockReset();
  mocks.refresh.mockReset();
  mocks.formatNumber.mockClear();
  respond({ outcome: "ok", data: OVERVIEW });
});

afterEach(() => {
  mocks.formatNumber.mockClear();
});

describe("OverviewPage shell", () => {
  it('renders the shell and an h1 "Overview" with the Overview link current', async () => {
    await renderPage();
    expect(screen.getByRole("heading", { level: 1, name: en.nav.overview })).toBeVisible();
    expect(screen.getByRole("link", { name: en.nav.overview })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("uses the verified session user", async () => {
    await renderPage();
    expect(screen.getByRole("button", { name: en.topbar.account })).toHaveTextContent("ST");
    fireEvent.keyDown(screen.getByRole("button", { name: en.topbar.account }), { key: "Enter" });
    const menu = await within(document.body).findByRole("menu");
    expect(
      within(menu).getByText("Staff User", { selector: "span[dir=auto]" }),
    ).toBeInTheDocument();
    expect(within(menu).getByText("Platform admin")).toBeInTheDocument();
  });

  it("renders the Arabic heading for the ar cookie", async () => {
    mocks.locale = "ar";
    await renderPage();
    expect(screen.getByRole("heading", { level: 1, name: ar.nav.overview })).toBeVisible();
  });

  it("asks the API for the overview once, with no arguments", async () => {
    await renderPage();
    expect(mocks.getOverview).toHaveBeenCalledTimes(1);
    expect(mocks.getOverview).toHaveBeenCalledWith();
  });
});

describe("OverviewPage with data", () => {
  it("shows the total and the three status counts from the DTO", async () => {
    await renderPage();
    const expected: ReadonlyArray<readonly [string, number]> = [
      [en.overview.total, 1234],
      [en.overview.active, 1000],
      [en.overview.suspended, 200],
      [en.overview.cancelled, 34],
    ];
    for (const [label, value] of expected) {
      const group = screen.getByRole("group", { name: label });
      expect(within(group).getByText(formatNumber("en", value))).toBeInTheDocument();
    }
  });

  it("formats the counts through the app's locale formatter in Arabic", async () => {
    // Which digits `ar` uses depends on the ICU build (Arabic-Indic or Latin), so the test pins
    // the formatter, not a script: the cell is exactly `formatNumber("ar", n)`.
    mocks.locale = "ar";
    await renderPage();
    const expected: ReadonlyArray<readonly [string, number]> = [
      [ar.overview.total, 1234],
      [ar.overview.active, 1000],
      [ar.overview.suspended, 200],
      [ar.overview.cancelled, 34],
    ];
    for (const [label, value] of expected) {
      const group = screen.getByRole("group", { name: label });
      expect(within(group).getByText(formatNumber("ar", value))).toBeInTheDocument();
    }
  });

  it("hands the ar locale and each raw DTO count to the formatter", async () => {
    // The ICU build may render `ar` and `en` identically, so output cannot show which locale the
    // page passed: the spy on the formatter does.
    mocks.locale = "ar";
    await renderPage();
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls).toEqual([
      ["ar", 1234],
      ["ar", 1000],
      ["ar", 200],
      ["ar", 34],
    ]);
  });

  it("hands the en locale to the formatter when there is no locale cookie", async () => {
    await renderPage();
    const locales = mocks.formatNumber.mock.calls.map(([locale]) => locale);
    expect(locales).toEqual(["en", "en", "en", "en"]);
  });

  it("shows the total exactly as the DTO reports it, never recomputed from the statuses", async () => {
    respond({
      outcome: "ok",
      data: { ...OVERVIEW, total: 79, byStatus: { active: 11, suspended: 22, cancelled: 33 } },
    });
    await renderPage();
    const total = screen.getByRole("group", { name: en.overview.total });
    expect(within(total).getByText("79")).toBeInTheDocument();
    expect(screen.queryByText("66")).toBeNull();
    expect(mocks.formatNumber.mock.calls.map(([, value]) => value)).toEqual([79, 11, 22, 33]);
  });

  it("shows zero counts as zero when the platform really has no merchants", async () => {
    respond({
      outcome: "ok",
      data: { total: 0, byStatus: { active: 0, suspended: 0, cancelled: 0 }, newest: [] },
    });
    await renderPage();
    const total = screen.getByRole("group", { name: en.overview.total });
    expect(within(total).getByText("0")).toBeInTheDocument();
    expect(screen.getByText(en.overview.newestEmpty)).toBeInTheDocument();
  });

  it("lists the newest merchants as links to their 360 page", async () => {
    await renderPage();
    const table = screen.getByRole("table", { name: en.overview.newestTitle });
    for (const n of [1, 2, 3, 4, 5]) {
      expect(within(table).getByRole("link", { name: `Store ${n}` })).toHaveAttribute(
        "href",
        `/merchants/00000000-0000-4000-8000-00000000000${n}`,
      );
    }
    expect(within(table).getAllByRole("link")).toHaveLength(5);
  });

  it("wraps every merchant name and slug in <bdi dir=auto>", async () => {
    respond({
      outcome: "ok",
      data: {
        ...OVERVIEW,
        newest: [merchant(1, { name: "متجر الأمل", slug: "al-amal" }), merchant(2)],
      },
    });
    await renderPage();
    for (const text of ["متجر الأمل", "al-amal", "Store 2", "store-2"]) {
      expect(screen.getByText(text).closest("bdi"), text).toHaveAttribute("dir", "auto");
    }
  });

  it("links to the full merchants list", async () => {
    await renderPage();
    expect(screen.getByRole("link", { name: en.overview.viewAll })).toHaveAttribute(
      "href",
      "/merchants",
    );
  });

  it("never shows a revenue, health or churn figure", async () => {
    const { main } = await renderPage();
    expect(main.textContent).not.toMatch(/mrr|health|churn|revenue|sample|demo/i);
  });
});

describe("OverviewPage failure states", () => {
  it.each(["en", "ar"] as const)(
    "PLATFORM_MODE_OFF shows the mode-off panel and no digits from any count (%s)",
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
      expect(within(main).queryByRole("group")).toBeNull();
      expect(within(main).queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["a 500", { outcome: "error", message: "boom", status: 500 }],
    ["a plain 503", { outcome: "error", message: "down", status: 503, code: "UNAVAILABLE" }],
    ["a network error", { outcome: "error", message: "offline" }],
    ["a bad response shape", { outcome: "error", message: "unexpected response shape" }],
    ["a not-found answer", { outcome: "not_found" }],
  ] as const)("%s shows the error panel with Try again and no numbers", async (_name, result) => {
    respond(result);
    const { main } = await renderPage();
    expect(within(main).getByText(en.states.loadFailed)).toBeVisible();
    fireEvent.click(within(main).getByRole("button", { name: en.states.tryAgain }));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(main.textContent).not.toMatch(ANY_DIGIT);
    expect(within(main).queryByRole("group")).toBeNull();
    expect(within(main).queryByRole("table")).toBeNull();
  });

  it.each([401, 403])("a %s shows the no-access panel and no numbers", async (status) => {
    respond({ outcome: "unauthorized", status });
    const { main } = await renderPage();
    expect(within(main).getByText(en.states.unauthorized)).toBeVisible();
    expect(main.textContent).not.toMatch(ANY_DIGIT);
    expect(within(main).queryByRole("button", { name: en.states.tryAgain })).toBeNull();
  });

  it("shows the Arabic error copy for the ar cookie", async () => {
    mocks.locale = "ar";
    respond({ outcome: "error", message: "boom", status: 500 });
    const { main } = await renderPage();
    expect(within(main).getByText(ar.states.loadFailed)).toBeVisible();
    expect(within(main).getByRole("button", { name: ar.states.tryAgain })).toBeVisible();
  });
});
