import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as React from "react";
import type * as RuntimeApi from "./runtime-api";

const shop = vi.hoisted(() => ({ id: "shop-1" }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-shop-id": shop.id }),
}));
vi.mock("./runtime-api", async (original) => ({
  ...(await original<typeof RuntimeApi>()),
  currentShopId: async () => shop.id,
}));

/**
 * The real `unstable_cache` keeps a value across requests under its key parts and stores nothing when
 * the function throws; this does the same in memory.
 */
const store = new Map<string, unknown>();
const cacheCalls: {
  keyParts: readonly string[];
  options: { tags: string[]; revalidate: number };
}[] = [];
vi.mock("next/cache", () => ({
  unstable_cache: (
    fn: () => Promise<unknown>,
    keyParts: readonly string[],
    options: { tags: string[]; revalidate: number },
  ) => {
    cacheCalls.push({ keyParts, options });
    return async () => {
      const key = JSON.stringify(keyParts);
      if (store.has(key)) return store.get(key);
      const value = await fn();
      store.set(key, value);
      return value;
    };
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof React>()),
  cache: <T>(fn: T): T => fn,
}));

const fetchMock = vi.fn();
const { getRequestSiteType } = await import("./site-type");

const answer = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
const bodyOf = (siteType: string) => ({ name: "Shop", currency: "EGP", siteType });

/** Like a real fetch: pending until the request's signal aborts, then it rejects. */
function hang(_url: string, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });
}

beforeEach(() => {
  expect.hasAssertions();
  store.clear();
  cacheCalls.length = 0;
  shop.id = "shop-1";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("getRequestSiteType (the homepage's site-type read)", () => {
  it("reads the site type once and serves later renders from the cross-request cache", async () => {
    fetchMock.mockImplementation(async () => answer(bodyOf("lead_site")));

    expect(await getRequestSiteType()).toBe("lead_site");
    expect(await getRequestSiteType()).toBe("lead_site");
    expect(await getRequestSiteType()).toBe("lead_site");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cacheCalls[0]?.keyParts).toEqual(["public-store", "shop-1", "site-type"]);
    expect(cacheCalls[0]?.options).toEqual({ tags: ["os:shop-1"], revalidate: 60 });
  });

  it("keys the cache by shop: one shop's site type is never served to another", async () => {
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      answer(
        bodyOf(
          (init.headers as Record<string, string>)["x-tenant-id"] === "shop-2"
            ? "lead_site"
            : "store",
        ),
      ),
    );

    shop.id = "shop-2";
    expect(await getRequestSiteType()).toBe("lead_site");
    shop.id = "shop-1";
    expect(await getRequestSiteType()).toBe("store");
    shop.id = "shop-2";
    expect(await getRequestSiteType()).toBe("lead_site");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const tenants = fetchMock.mock.calls.map(
      ([, init]) =>
        (init as RequestInit & { headers: Record<string, string> }).headers["x-tenant-id"],
    );
    expect(tenants).toEqual(["shop-2", "shop-1"]);
    expect([...store.keys()].sort()).toEqual([
      JSON.stringify(["public-store", "shop-1", "site-type"]),
      JSON.stringify(["public-store", "shop-2", "site-type"]),
    ]);
  });

  it("is a store when the read fails, and a failure is never cached", async () => {
    fetchMock.mockImplementationOnce(async () => answer({}, 500));
    expect(await getRequestSiteType()).toBe("store");
    expect(store.size).toBe(0);

    fetchMock.mockImplementationOnce(async () => answer(bodyOf("lead_site")));
    expect(await getRequestSiteType()).toBe("lead_site");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("is a store for a body that is not a usable store, and for a thrown fetch", async () => {
    fetchMock.mockImplementationOnce(async () => answer(bodyOf("kiosk")));
    expect(await getRequestSiteType()).toBe("store");
    fetchMock.mockRejectedValueOnce(new Error("down"));
    expect(await getRequestSiteType()).toBe("store");
  });

  it("gives a hung /public/store 1.5 s, then falls back to a store", async () => {
    fetchMock.mockImplementation(hang);
    const started = Date.now();

    expect(await getRequestSiteType()).toBe("store");

    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(1_400);
    expect(waited).toBeLessThan(3_000);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.cache).toBe("no-store");
    expect(store.size).toBe(0);
  }, 10_000);
});
