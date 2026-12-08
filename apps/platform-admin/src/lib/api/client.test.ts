import { afterEach, beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  cookies: vi.fn(),
  verify: vi.fn(),
  jwks: vi.fn(() => "keyset"),
}));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("jose", () => ({ createRemoteJWKSet: mocks.jwks, jwtVerify: mocks.verify }));
import { getPlatformApi, isPlatformModeOff } from "./client";
const payload = {
  sub: "id",
  kind: "staff",
  tenant_id: "00000000-0000-4000-8000-000000000001",
  roles: ["admin"],
};
const valid = (value: unknown): value is { count: number } =>
  typeof value === "object" &&
  value !== null &&
  "count" in value &&
  typeof value.count === "number";
beforeEach(() => {
  expect.hasAssertions();
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", payload.tenant_id);
  vi.stubEnv("RUNTIME_API_URL", "https://runtime.test");
  mocks.cookies.mockResolvedValue({ get: () => ({ value: "jwt" }) });
  mocks.verify.mockResolvedValue({ payload });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("no cookie does not fetch even with an unrelated service token", async () => {
  mocks.cookies.mockResolvedValue({ get: () => undefined });
  vi.stubEnv("ADMIN_API_TOKEN", "x");
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "unauthorized",
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it("invalid cookie does not fetch", async () => {
  mocks.verify.mockRejectedValue(new Error("invalid"));
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "unauthorized",
  });
  expect(fetcher).not.toHaveBeenCalled();
});
it("forwards only tenant and bearer headers", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ count: 3 }));
  vi.stubGlobal("fetch", fetcher);
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "ok",
    data: { count: 3 },
  });
  expect(fetcher.mock.calls[0]?.[1].headers).toEqual({
    "x-tenant-id": payload.tenant_id,
    authorization: "Bearer jwt",
  });
});
it.each([401, 403])("returns unauthorized for %s", async (status) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "unauthorized",
    status,
  });
});
it("returns not found", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "not_found",
  });
});
it.each([{ code: "PLATFORM_MODE_OFF" }, { error: { code: "PLATFORM_MODE_OFF" } }])(
  "preserves mode-off envelope",
  async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(body, { status: 503 })));
    const result = await getPlatformApi("/api/v1/platform/overview", valid);
    expect(result).toMatchObject({ outcome: "error", status: 503, code: "PLATFORM_MODE_OFF" });
    expect(isPlatformModeOff(result)).toBe(true);
  },
);
it("handles bad response shape and network errors", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValueOnce(Response.json({})).mockRejectedValueOnce(new Error("offline")),
  );
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toMatchObject({
    outcome: "error",
  });
  expect(await getPlatformApi("/api/v1/platform/overview", valid)).toEqual({
    outcome: "error",
    message: "offline",
  });
});
it("times out even if response body never finishes", async () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, status: 200, text: () => new Promise(() => undefined) }),
  );
  const result = getPlatformApi("/api/v1/platform/overview", valid, { timeoutMs: 1000 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(await result).toMatchObject({ outcome: "error" });
});
