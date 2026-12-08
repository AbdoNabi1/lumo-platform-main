import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  verify: vi.fn(),
  jwks: vi.fn(() => "keyset"),
}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("jose", () => ({ createRemoteJWKSet: mocks.jwks, jwtVerify: mocks.verify }));

import { isPlatformModeOff } from "./client";
import {
  getOverview,
  isPlatformMerchantPage,
  isPlatformMerchantRow,
  isPlatformOverview,
  listMerchants,
} from "./platform";

const TENANT = "00000000-0000-4000-8000-000000000001";

const row = {
  id: "00000000-0000-4000-8000-000000000002",
  slug: "alpha-store",
  name: "Alpha Store",
  status: "active",
  createdAt: "2026-12-07T10:15:00.000Z",
  ownerEmail: "owner@alpha.test",
};
const overview = {
  total: 3,
  byStatus: { active: 2, suspended: 1, cancelled: 0 },
  newest: [row],
};
const page = {
  items: [row],
  pageInfo: { hasNextPage: true, endCursor: "Y3Vyc29y" },
  total: 7,
};

function stubFetch(body: unknown, status = 200) {
  const fetcher = vi.fn().mockResolvedValue(Response.json(body, { status }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

function requestedUrl(fetcher: ReturnType<typeof vi.fn>): string {
  return String(fetcher.mock.calls[0]?.[0]);
}

beforeEach(() => {
  expect.hasAssertions();
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", TENANT);
  vi.stubEnv("RUNTIME_API_URL", "https://runtime.test");
  mocks.cookies.mockResolvedValue({ get: () => ({ value: "jwt" }) });
  mocks.verify.mockResolvedValue({
    payload: { sub: "id", kind: "staff", tenant_id: TENANT, roles: ["admin"] },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("getOverview", () => {
  it("calls exactly GET /api/v1/platform/overview and returns the DTO", async () => {
    const fetcher = stubFetch(overview);
    expect(await getOverview()).toEqual({ outcome: "ok", data: overview });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(requestedUrl(fetcher)).toBe("https://runtime.test/api/v1/platform/overview");
    expect(fetcher.mock.calls[0]?.[1].method).toBeUndefined();
  });

  it("rejects a body whose counts are missing", async () => {
    stubFetch({ ...overview, byStatus: { active: 2, suspended: 1 } });
    expect(await getOverview()).toMatchObject({ outcome: "error" });
  });

  it("passes PLATFORM_MODE_OFF through isPlatformModeOff", async () => {
    stubFetch({ code: "PLATFORM_MODE_OFF", message: "off", retryable: false, fields: [] }, 503);
    const result = await getOverview();
    expect(isPlatformModeOff(result)).toBe(true);
    expect(result).toMatchObject({ outcome: "error", status: 503, code: "PLATFORM_MODE_OFF" });
  });

  it("keeps a plain 503 apart from mode-off", async () => {
    stubFetch({ code: "UNAVAILABLE" }, 503);
    expect(isPlatformModeOff(await getOverview())).toBe(false);
  });
});

describe("listMerchants", () => {
  it("calls GET /api/v1/platform/merchants with no query when nothing is set", async () => {
    const fetcher = stubFetch(page);
    expect(await listMerchants()).toEqual({ outcome: "ok", data: page });
    expect(requestedUrl(fetcher)).toBe("https://runtime.test/api/v1/platform/merchants");
  });

  it("builds the query with URLSearchParams and trims q", async () => {
    const fetcher = stubFetch(page);
    await listMerchants({ q: "  Alpha Store  ", status: "suspended", after: "abc_-", limit: 10 });
    expect(requestedUrl(fetcher)).toBe(
      "https://runtime.test/api/v1/platform/merchants?q=Alpha+Store&status=suspended&after=abc_-&limit=10",
    );
  });

  it("encodes q safely (an email, Arabic, reserved characters)", async () => {
    const fetcher = stubFetch(page);
    await listMerchants({ q: "a&b=c#d" });
    expect(requestedUrl(fetcher)).toBe(
      "https://runtime.test/api/v1/platform/merchants?q=a%26b%3Dc%23d",
    );
    const url = new URL(requestedUrl(fetcher));
    expect(url.searchParams.get("q")).toBe("a&b=c#d");
  });

  it.each([{ q: "" }, { q: "   " }, { q: undefined }])("omits an empty q (%j)", async (params) => {
    const fetcher = stubFetch(page);
    await listMerchants(params);
    expect(requestedUrl(fetcher)).toBe("https://runtime.test/api/v1/platform/merchants");
  });

  it("omits limit unless it is set, and an empty after", async () => {
    const fetcher = stubFetch(page);
    await listMerchants({ status: "active", after: "" });
    expect(requestedUrl(fetcher)).toBe(
      "https://runtime.test/api/v1/platform/merchants?status=active",
    );
    expect(requestedUrl(fetcher)).not.toContain("limit");
  });

  it("rejects a page whose total is missing or whose row has an unknown status", async () => {
    stubFetch({ items: [row], pageInfo: page.pageInfo });
    expect(await listMerchants()).toMatchObject({ outcome: "error" });
    stubFetch({ ...page, items: [{ ...row, status: "deleted" }] });
    expect(await listMerchants()).toMatchObject({ outcome: "error" });
  });

  it("passes PLATFORM_MODE_OFF through isPlatformModeOff", async () => {
    stubFetch({ error: { code: "PLATFORM_MODE_OFF" } }, 503);
    expect(isPlatformModeOff(await listMerchants())).toBe(true);
  });

  it("surfaces a 422 with its code so the page can tell a bad cursor from an outage", async () => {
    stubFetch({ code: "VALIDATION", fields: [{ field: "after", message: "bad" }] }, 422);
    expect(await listMerchants({ after: "nope" })).toMatchObject({
      outcome: "error",
      status: 422,
      code: "VALIDATION",
    });
  });

  it("returns unauthorized for 401 and 403", async () => {
    stubFetch({}, 403);
    expect(await listMerchants()).toEqual({ outcome: "unauthorized", status: 403 });
  });
});

describe("validators", () => {
  it("accept the C2 DTOs, including a null owner email and an empty page", () => {
    expect(isPlatformMerchantRow(row)).toBe(true);
    expect(isPlatformMerchantRow({ ...row, ownerEmail: null })).toBe(true);
    expect(isPlatformOverview(overview)).toBe(true);
    expect(
      isPlatformOverview({
        total: 0,
        byStatus: { active: 0, suspended: 0, cancelled: 0 },
        newest: [],
      }),
    ).toBe(true);
    expect(isPlatformMerchantPage(page)).toBe(true);
    expect(
      isPlatformMerchantPage({
        items: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        total: 0,
      }),
    ).toBe(true);
  });

  it("reject a missing count, a wrong status string and wrong types", () => {
    expect(isPlatformOverview({ ...overview, total: undefined })).toBe(false);
    expect(isPlatformOverview({ ...overview, byStatus: { active: 1, suspended: 1 } })).toBe(false);
    expect(
      isPlatformOverview({ ...overview, byStatus: { active: "2", suspended: 1, cancelled: 0 } }),
    ).toBe(false);
    expect(
      isPlatformOverview({ ...overview, byStatus: { active: -1, suspended: 1, cancelled: 0 } }),
    ).toBe(false);
    expect(isPlatformOverview({ ...overview, newest: [{ ...row, status: "paused" }] })).toBe(false);
    expect(isPlatformMerchantRow({ ...row, status: "ACTIVE" })).toBe(false);
    expect(isPlatformMerchantRow({ ...row, createdAt: 1 })).toBe(false);
    expect(isPlatformMerchantRow({ ...row, ownerEmail: undefined })).toBe(false);
    expect(isPlatformMerchantPage({ ...page, total: "7" })).toBe(false);
    expect(
      isPlatformMerchantPage({ ...page, pageInfo: { hasNextPage: "yes", endCursor: null } }),
    ).toBe(false);
    expect(isPlatformMerchantPage({ ...page, pageInfo: { hasNextPage: true, endCursor: 5 } })).toBe(
      false,
    );
    expect(isPlatformMerchantPage(null)).toBe(false);
    expect(isPlatformMerchantPage([])).toBe(false);
  });
});
