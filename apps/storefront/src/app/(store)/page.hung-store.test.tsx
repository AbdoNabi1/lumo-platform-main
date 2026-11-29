import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as React from "react";
import { render, screen } from "@testing-library/react";
import type * as Homepage from "@/lib/homepage";
import { FALLBACK_SHELL } from "@/lib/online-store";

/**
 * The homepage with the real site-type reader and the real Runtime reads, and only `/public/store`
 * hanging (Sol C3): the page must reach its store fallback inside the deadline, and the homepage
 * document must not wait behind the hung read.
 */
vi.mock("@/lib/request-locale", () => ({
  getRequestShell: async () => ({ ...FALLBACK_SHELL, storeName: "Shop" }),
  getRequestLocale: async () => "ar",
  getPreviewToken: async () => null,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("react", async (original) => ({
  ...(await original<typeof React>()),
  cache: <T,>(fn: T): T => fn,
}));
const store = new Map<string, unknown>();
vi.mock("next/cache", () => ({
  unstable_cache: (fn: () => Promise<unknown>, keyParts: readonly string[]) => async () => {
    const key = JSON.stringify(keyParts);
    if (!store.has(key)) store.set(key, await fn());
    return store.get(key);
  },
}));
vi.mock("@/app/(store)/lead-actions", () => ({ submitLead: vi.fn() }));
vi.mock("@/app/(store)/cart/actions", () => ({ addToCart: vi.fn() }));
vi.mock("@/lib/catalog", () => ({
  AvailabilityBook: { load: async () => null },
  priceOf: () => ({ status: "unavailable" }),
}));
vi.mock("@/lib/section-data", () => ({ loadSectionData: async () => new Map() }));
const home = vi.hoisted(() => ({ getHomepage: vi.fn() }));
vi.mock("@/lib/homepage", async (original) => ({
  ...(await original<typeof Homepage>()),
  getHomepage: home.getHomepage,
}));

const { DEFAULT_HOME } = await import("@/lib/homepage");
const { default: Home } = await import("./page");

const fetchMock = vi.fn();

/** Like a real fetch: pending until the request's signal aborts, then it rejects. */
function hang(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
}

beforeEach(() => {
  expect.hasAssertions();
  store.clear();
  fetchMock.mockReset().mockImplementation(hang);
  vi.stubGlobal("fetch", fetchMock);
  home.getHomepage.mockReset().mockResolvedValue(DEFAULT_HOME);
});

describe("Home with a hanging /public/store", () => {
  it("renders as a store inside the deadline, without the homepage waiting behind the read", async () => {
    const started = Date.now();
    let homepageReadAt = -1;
    home.getHomepage.mockImplementation(async () => {
      homepageReadAt = Date.now() - started;
      return DEFAULT_HOME;
    });

    render(await Home());

    const waited = Date.now() - started;
    expect(waited).toBeLessThan(3_000);
    expect(homepageReadAt).toBeGreaterThanOrEqual(0);
    expect(homepageReadAt).toBeLessThan(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Shop");
    // The store fallback: the commerce shelves are shown, nothing is a lead site.
    expect(screen.getByRole("heading", { level: 2, name: "المنتجات" })).toBeInTheDocument();
  }, 10_000);
});
