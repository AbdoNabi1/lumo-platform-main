import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { optionalEnv, requireProdEnv } from "./env";

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("requireProdEnv", () => {
  it("returns the dev default when APP_ENV is unset (defaults to local)", () => {
    vi.stubEnv("APP_ENV", "");
    delete process.env["APP_ENV"];
    delete process.env["PLATFORM_ADMIN_TENANT_ID"];
    expect(requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toBe("tenant-local");
  });

  it("returns the dev default when APP_ENV=local and the var is unset", () => {
    vi.stubEnv("APP_ENV", "local");
    delete process.env["PLATFORM_ADMIN_TENANT_ID"];
    expect(requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toBe("tenant-local");
  });

  it("returns the dev default when APP_ENV=development and the var is unset", () => {
    vi.stubEnv("APP_ENV", "development");
    delete process.env["PLATFORM_ADMIN_TENANT_ID"];
    expect(requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toBe("tenant-local");
  });

  it("throws when APP_ENV=production and the var is unset — never falls back to localhost", () => {
    vi.stubEnv("APP_ENV", "production");
    delete process.env["PLATFORM_ADMIN_TENANT_ID"];
    expect(() => requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toThrow(
      /Missing production environment variable: PLATFORM_ADMIN_TENANT_ID/,
    );
  });

  it("throws when APP_ENV=staging and the var is unset", () => {
    vi.stubEnv("APP_ENV", "staging");
    delete process.env["PLATFORM_ADMIN_TENANT_ID"];
    expect(() => requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toThrow();
  });

  it("returns the real value when set, regardless of APP_ENV", () => {
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("PLATFORM_ADMIN_TENANT_ID", "00000000-0000-4000-8000-000000000001");
    expect(requireProdEnv("PLATFORM_ADMIN_TENANT_ID", "tenant-local")).toBe(
      "00000000-0000-4000-8000-000000000001",
    );
  });
});

describe("optionalEnv", () => {
  it("returns the fallback when unset", () => {
    delete process.env["AUTH_AUDIENCE"];
    expect(optionalEnv("AUTH_AUDIENCE", "morbeh-admin")).toBe("morbeh-admin");
  });

  it("returns the real value when set, even in production", () => {
    vi.stubEnv("APP_ENV", "production");
    vi.stubEnv("AUTH_AUDIENCE", "custom-audience");
    expect(optionalEnv("AUTH_AUDIENCE", "morbeh-admin")).toBe("custom-audience");
  });
});
