import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { cookiesMock, jwtVerifyMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  jwtVerifyMock: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: cookiesMock }));
vi.mock("jose", () => ({ createRemoteJWKSet: vi.fn(() => ({})), jwtVerify: jwtVerifyMock }));

const { fetchTrackingSettings, saveTrackingSettings } = await import("./tracking-settings");

const SETTINGS = {
  consentPolicy: "notice_only",
  cookieNoticeEnabled: true,
  version: 0,
  updatedAt: null,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  cookiesMock.mockResolvedValue({ get: () => undefined });
  vi.stubEnv("RUNTIME_API_URL", "http://runtime.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("fetchTrackingSettings", () => {
  it("GETs /api/v1/tracking/settings and returns the settings", async () => {
    expect.hasAssertions();
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, SETTINGS));
    vi.stubGlobal("fetch", fetchMock);

    expect(await fetchTrackingSettings()).toEqual({ outcome: "ok", settings: SETTINGS });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://runtime.test/api/v1/tracking/settings");
    expect(init.method ?? "GET").toBe("GET");
  });

  it("is unauthorized for a 401 and a 403, and an error for any other failure or a bad shape", async () => {
    expect.hasAssertions();
    for (const status of [401, 403]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, {})));
      expect(await fetchTrackingSettings()).toEqual({ outcome: "unauthorized" });
    }
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(500, {})));
    expect((await fetchTrackingSettings()).outcome).toBe("error");
    for (const bad of [
      { ...SETTINGS, consentPolicy: "everything" },
      { ...SETTINGS, cookieNoticeEnabled: "yes" },
      { ...SETTINGS, version: -1 },
      { ...SETTINGS, version: 1.5 },
      { ...SETTINGS, updatedAt: 3 },
      { cookieNoticeEnabled: true },
    ]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, bad)));
      expect((await fetchTrackingSettings()).outcome, JSON.stringify(bad)).toBe("error");
    }
  });
});

describe("saveTrackingSettings", () => {
  it("PUTs exactly the three strict fields with the Idempotency-Key", async () => {
    expect.hasAssertions();
    const saved = {
      ...SETTINGS,
      cookieNoticeEnabled: false,
      version: 1,
      updatedAt: "2026-11-28T10:00:00.000Z",
    };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, saved));
    vi.stubGlobal("fetch", fetchMock);

    const result = await saveTrackingSettings(
      { consentPolicy: "notice_only", cookieNoticeEnabled: false, expectedVersion: 0 },
      "key-1",
    );

    expect(result).toEqual({ outcome: "ok", data: saved });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://runtime.test/api/v1/tracking/settings");
    expect(init.method).toBe("PUT");
    expect((init.headers as Record<string, string>)["idempotency-key"]).toBe("key-1");
    expect(JSON.parse(String(init.body))).toEqual({
      consentPolicy: "notice_only",
      cookieNoticeEnabled: false,
      expectedVersion: 0,
    });
  });

  it("maps 409, 422 and 403 to their own outcomes", async () => {
    expect.hasAssertions();
    const input = {
      consentPolicy: "notice_only",
      cookieNoticeEnabled: true,
      expectedVersion: 2,
    } as const;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(jsonResponse(409, { code: "CONFLICT", message: "stale" })),
    );
    expect((await saveTrackingSettings(input, "k")).outcome).toBe("conflict");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(jsonResponse(422, { code: "VALIDATION", message: "bad", fields: [] })),
    );
    expect((await saveTrackingSettings(input, "k")).outcome).toBe("invalid");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(403, {})));
    expect((await saveTrackingSettings(input, "k")).outcome).toBe("forbidden");
  });
});
