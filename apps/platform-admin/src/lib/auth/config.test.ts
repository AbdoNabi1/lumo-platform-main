import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  authSettings,
  jwksFetchHeaders,
  platformTenantId,
  runtimeApiUrl,
  SESSION_COOKIE,
  SESSION_COOKIE_ATTRIBUTES,
} from "./config";
beforeEach(() => expect.hasAssertions());
afterEach(() => vi.unstubAllEnvs());
it("uses a host-only secure cookie and local defaults", () => {
  vi.stubEnv("APP_ENV", "local");
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "");
  expect(SESSION_COOKIE).toBe("morbeh_platform_session");
  expect(SESSION_COOKIE_ATTRIBUTES).toEqual({
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
  });
  expect(platformTenantId()).toBe("tenant-local");
  expect(jwksFetchHeaders()).toEqual({ "x-tenant-id": "tenant-local" });
  expect(runtimeApiUrl()).toBeTruthy();
  expect(authSettings().audience).toBeTruthy();
});
it("fails closed without a production platform tenant", () => {
  vi.stubEnv("APP_ENV", "production");
  vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "");
  expect(platformTenantId).toThrow();
});
