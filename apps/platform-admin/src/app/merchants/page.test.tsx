import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult } from "@/lib/api/client";
import type { PlatformMerchantPage, PlatformMerchantRow } from "@/lib/api/platform";
import type * as FormatModule from "@/lib/format";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import MerchantsPage from "./page";

const mocks = vi.hoisted(() => ({
  locale: undefined as string | undefined,
  listMerchants: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  query: "",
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
    push: mocks.push,
    replace: vi.fn(),
    prefetch: vi.fn(),
    refresh: mocks.refresh,
  }),
  usePathname: () => "/merchants",
  useSearchParams: () => new URLSearchParams(mocks.query),
}));
vi.mock("next/link", () => import("@/test/next-link-mock"));
vi.mock("@/lib/api/platform", () => ({ listMerchants: mocks.listMerchants }));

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

function pageOf(
  items: readonly PlatformMerchantRow[],
  overrides: Partial<PlatformMerchantPage> = {},
): PlatformMerchantPage {
  return {
    items,
    pageInfo: { hasNextPage: false, endCursor: items.length === 0 ? null : "end-cursor" },
    total: items.length,
    ...overrides,
  };
}

function respond(result: ApiResult<PlatformMerchantPage>): void {
  mocks.listMerchants.mockResolvedValue(result);
}

type SearchParams = Record<string, string | string[] | undefined>;

async function renderPage(searchParams: SearchParams = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    if (typeof value === "string") query.set(key, value);
  }
  mocks.query = query.toString();
  const view = render(await MerchantsPage({ searchParams: Promise.resolve(searchParams) }));
  return { ...view, main: screen.getByRole("main") };
}

const ANY_DIGIT = /[0-9٠-٩]/;

beforeEach(() => {
  expect.hasAssertions();
  mocks.locale = undefined;
  mocks.query = "";
  mocks.listMerchants.mockReset();
  mocks.refresh.mockReset();
  mocks.push.mockReset();
  mocks.formatNumber.mockClear();
  respond({ outcome: "ok", data: pageOf([merchant(1), merchant(2), merchant(3)], { total: 3 }) });
});

afterEach(() => {
  mocks.formatNumber.mockClear();
});

describe("MerchantsPage shell", () => {
  it('renders the shell and an h1 "Merchants" with the Merchants link current', async () => {
    await renderPage();
    expect(screen.getByRole("heading", { level: 1, name: en.nav.merchants })).toBeVisible();
    expect(screen.getByRole("link", { name: en.nav.merchants })).toHaveAttribute(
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
    expect(screen.getByRole("heading", { level: 1, name: ar.nav.merchants })).toBeVisible();
  });
});

describe("MerchantsPage search form", () => {
  it("is a GET form with q and status, and no client fetch", async () => {
    await renderPage();
    const form = screen.getByRole("search");
    expect(form).toHaveAttribute("method", "get");
    expect(within(form).getByRole("searchbox")).toHaveAttribute("name", "q");
    expect(within(form).getByRole("combobox")).toHaveAttribute("name", "status");
  });

  it("shows the current q and status in the form", async () => {
    await renderPage({ q: "alpha", status: "suspended" });
    expect(screen.getByRole("searchbox")).toHaveValue("alpha");
    expect(screen.getByRole("combobox")).toHaveValue("suspended");
  });
});

describe("MerchantsPage query handling", () => {
  it("reads page 1 with no arguments set when the URL has no query", async () => {
    await renderPage();
    expect(mocks.listMerchants).toHaveBeenCalledTimes(1);
    expect(mocks.listMerchants).toHaveBeenCalledWith({});
  });

  it("passes q, status and after from the URL to the API", async () => {
    await renderPage({ q: "alpha", status: "active", after: "cursor-1", stack: ",cursor-0" });
    expect(mocks.listMerchants).toHaveBeenCalledWith({
      q: "alpha",
      status: "active",
      after: "cursor-1",
    });
  });

  it("trims q before asking the API", async () => {
    await renderPage({ q: "  alpha  " });
    expect(mocks.listMerchants).toHaveBeenLastCalledWith({ q: "alpha" });
    expect(screen.getByRole("searchbox")).toHaveValue("alpha");
  });

  it("treats a blank q as absent", async () => {
    await renderPage({ q: "   " });
    expect(mocks.listMerchants).toHaveBeenLastCalledWith({});
    expect(screen.getByRole("searchbox")).toHaveValue("");
  });

  it("ignores an unknown status instead of sending it", async () => {
    await renderPage({ status: "deleted" });
    expect(mocks.listMerchants).toHaveBeenLastCalledWith({});
    expect(screen.getByRole("combobox")).toHaveValue("");
  });

  it("takes the first value of a repeated parameter", async () => {
    await renderPage({ q: ["first", "second"], status: ["cancelled", "active"] });
    expect(mocks.listMerchants).toHaveBeenLastCalledWith({ q: "first", status: "cancelled" });
  });

  it("cuts an over-long q to the 200 characters the API accepts", async () => {
    await renderPage({ q: "a".repeat(250) });
    expect(mocks.listMerchants).toHaveBeenLastCalledWith({ q: "a".repeat(200) });
  });
});

describe("MerchantsPage with rows", () => {
  it("shows the table with name, slug, owner email, status badge and a UTC date", async () => {
    respond({
      outcome: "ok",
      data: pageOf([merchant(1), merchant(2, { status: "suspended", ownerEmail: null })], {
        total: 2,
      }),
    });
    await renderPage();
    const table = screen.getByRole("table", { name: en.merchants.table.label });
    expect(within(table).getAllByRole("columnheader")).toHaveLength(5);
    expect(within(table).getByText("owner1@test.example").closest("bdi")).toHaveAttribute(
      "dir",
      "auto",
    );
    expect(within(table).getByText(en.merchants.status.active)).toHaveClass("bg-success-subtle");
    expect(within(table).getByText(en.merchants.status.suspended)).toHaveClass("bg-warning-subtle");
    expect(within(table).getByText(en.merchants.table.noOwner)).toBeInTheDocument();
    expect(within(table).getAllByText(/UTC$/)).toHaveLength(2);
  });

  it("wraps every merchant name and slug in <bdi dir=auto>", async () => {
    respond({
      outcome: "ok",
      data: pageOf([merchant(1, { name: "متجر الأمل", slug: "al-amal" }), merchant(2)]),
    });
    await renderPage();
    for (const text of ["متجر الأمل", "al-amal", "Store 2", "store-2"]) {
      expect(screen.getByText(text).closest("bdi"), text).toHaveAttribute("dir", "auto");
    }
  });

  it("shows the total from the DTO with locale digits", async () => {
    respond({ outcome: "ok", data: pageOf([merchant(1)], { total: 1234 }) });
    mocks.locale = "ar";
    await renderPage();
    expect(
      screen.getByText(ar.merchants.total.replace("{count}", formatNumber("ar", 1234))),
    ).toBeInTheDocument();
  });

  it("hands the ar locale and the raw DTO total to the formatter", async () => {
    // The ICU build may render `ar` and `en` identically, so output cannot show which locale the
    // page passed: the spy on the formatter does.
    respond({ outcome: "ok", data: pageOf([merchant(1)], { total: 1234 }) });
    mocks.locale = "ar";
    await renderPage();
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls).toEqual([["ar", 1234]]);
  });

  it("hands the en locale to the formatter when there is no locale cookie", async () => {
    respond({ outcome: "ok", data: pageOf([merchant(1)], { total: 57 }) });
    await renderPage();
    const calls = mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value]);
    expect(calls).toEqual([["en", 57]]);
  });

  it("shows Next on page 1 when there is a next page, with Previous disabled", async () => {
    respond({
      outcome: "ok",
      data: pageOf([merchant(1)], {
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
        total: 40,
      }),
    });
    await renderPage();
    expect(screen.getByRole("button", { name: en.pagination.next })).toBeEnabled();
    expect(screen.getByRole("button", { name: en.pagination.previous })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: en.pagination.next }));
    expect(mocks.push).toHaveBeenCalledWith("/merchants?stack=&after=cursor-1");
  });

  it("walks back through the stack and keeps q and status", async () => {
    respond({ outcome: "ok", data: pageOf([merchant(1)]) });
    await renderPage({ q: "a", status: "active", after: "c2", stack: ",c1" });
    fireEvent.click(screen.getByRole("button", { name: en.pagination.previous }));
    expect(mocks.push).toHaveBeenCalledWith("/merchants?q=a&status=active&after=c1&stack=");
  });

  it("shows no pagination on page 1 when everything fits", async () => {
    await renderPage();
    expect(screen.queryByRole("button", { name: en.pagination.next })).toBeNull();
    expect(screen.queryByRole("button", { name: en.pagination.previous })).toBeNull();
  });
});

describe("MerchantsPage empty states", () => {
  beforeEach(() => {
    respond({ outcome: "ok", data: pageOf([], { total: 0 }) });
  });

  it('page 1 with no filters and no rows says "no merchants yet"', async () => {
    await renderPage();
    expect(screen.getByText(en.merchants.empty.none)).toBeVisible();
    expect(screen.queryByText(en.merchants.empty.noMatch)).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it.each([{ q: "nothing" }, { status: "cancelled" }, { q: "nothing", status: "active" }])(
    'filters %j with no rows say "no match", not "no merchants yet"',
    async (params) => {
      await renderPage(params);
      expect(screen.getByText(en.merchants.empty.noMatch)).toBeVisible();
      expect(screen.queryByText(en.merchants.empty.none)).toBeNull();
      expect(screen.queryByRole("table")).toBeNull();
      expect(screen.getByRole("search")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: en.merchants.toolbar.clear })).toBeInTheDocument();
    },
  );

  it("a blank search with no rows still says no merchants yet", async () => {
    await renderPage({ q: "   ", status: "deleted" });
    expect(screen.getByText(en.merchants.empty.none)).toBeVisible();
  });

  it("a later empty page keeps the table frame and an enabled Previous", async () => {
    await renderPage({ after: "cursor-2", stack: ",cursor-1" });
    expect(screen.getByRole("table", { name: en.merchants.table.label })).toBeInTheDocument();
    expect(screen.getAllByRole("columnheader")).toHaveLength(5);
    expect(screen.getByText(en.merchants.table.emptyPage)).toBeInTheDocument();
    expect(screen.queryByText(en.merchants.empty.none)).toBeNull();
    expect(screen.queryByText(en.merchants.empty.noMatch)).toBeNull();
    const previous = screen.getByRole("button", { name: en.pagination.previous });
    expect(previous).toBeEnabled();
    fireEvent.click(previous);
    expect(mocks.push).toHaveBeenCalledWith("/merchants?after=cursor-1&stack=");
  });

  it("a later empty page with filters also keeps the frame and Previous", async () => {
    await renderPage({ q: "a", after: "cursor-1" });
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.pagination.previous })).toBeEnabled();
    expect(screen.queryByText(en.merchants.empty.noMatch)).toBeNull();
  });
});

describe("MerchantsPage failure states", () => {
  it.each(["en", "ar"] as const)(
    "PLATFORM_MODE_OFF shows the mode-off panel and no digits (%s)",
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
      expect(main.textContent).not.toMatch(ANY_DIGIT);
      expect(within(main).queryByRole("table")).toBeNull();
      expect(within(main).queryByRole("button")).toBeNull();
    },
  );

  it.each([
    ["a 500", { outcome: "error", message: "boom", status: 500 }],
    ["a network error", { outcome: "error", message: "offline" }],
    ["a not-found answer", { outcome: "not_found" }],
  ] as const)("%s shows the error panel with Try again and no rows", async (_name, result) => {
    respond(result);
    const { main } = await renderPage({ q: "alpha" });
    expect(within(main).getByText(en.states.loadFailed)).toBeVisible();
    fireEvent.click(within(main).getByRole("button", { name: en.states.tryAgain }));
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(within(main).queryByRole("table")).toBeNull();
    expect(main.textContent).not.toMatch(ANY_DIGIT);
  });

  it.each([401, 403])("a %s shows the no-access panel", async (status) => {
    respond({ outcome: "unauthorized", status });
    const { main } = await renderPage();
    expect(within(main).getByText(en.states.unauthorized)).toBeVisible();
    expect(within(main).queryByRole("table")).toBeNull();
    expect(main.textContent).not.toMatch(ANY_DIGIT);
  });

  it("a 422 (a bad cursor in the URL) offers the first page instead of a pointless retry", async () => {
    respond({ outcome: "error", message: "bad", status: 422, code: "VALIDATION" });
    const { main } = await renderPage({ after: "garbage" });
    expect(within(main).getByText(en.merchants.badRequest)).toBeVisible();
    expect(within(main).getByRole("link", { name: en.merchants.firstPage })).toHaveAttribute(
      "href",
      "/merchants",
    );
    expect(within(main).queryByRole("button", { name: en.states.tryAgain })).toBeNull();
  });

  describe("the 422 back-to-first-page link", () => {
    beforeEach(() => {
      respond({ outcome: "error", message: "bad", status: 422, code: "VALIDATION" });
    });

    async function firstPageHref(searchParams: SearchParams): Promise<string | null> {
      const { main } = await renderPage(searchParams);
      expect(within(main).getByText(en.merchants.badRequest)).toBeVisible();
      return within(main).getByRole("link", { name: en.merchants.firstPage }).getAttribute("href");
    }

    it("keeps a valid q and status and drops after and stack", async () => {
      expect(await firstPageHref({ q: "acme", status: "active", after: "x", stack: "y" })).toBe(
        "/merchants?q=acme&status=active",
      );
    });

    it("keeps q alone when there is no status", async () => {
      expect(await firstPageHref({ q: "  acme  ", after: "x" })).toBe("/merchants?q=acme");
    });

    it("drops an invalid status, so the link cannot loop into the same 422", async () => {
      expect(await firstPageHref({ status: "bogus", after: "x" })).toBe("/merchants");
    });

    it("drops a blank q", async () => {
      expect(await firstPageHref({ q: "  ", after: "x" })).toBe("/merchants");
    });

    it("encodes q so the link stays one valid query string", async () => {
      expect(await firstPageHref({ q: "a&b=c d", status: "cancelled" })).toBe(
        "/merchants?q=a%26b%3Dc+d&status=cancelled",
      );
    });
  });
});
