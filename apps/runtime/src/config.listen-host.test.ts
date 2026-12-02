import { logger } from "@platform/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig } from "./config";

/**
 * API_LISTEN_HOST picks the address the API binds. The default stays IPv4-any ("0.0.0.0") so a host
 * without IPv6 still boots; Railway private networking sets "::". A mis-set value must never take the
 * API down (the O15 lesson): it is treated as unset and ONE warning names the variable, not the value.
 */
beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const base = {
  DATABASE_URL: "postgresql://u:***@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  AUTH_ISSUER_URL: "https://issuer.example/",
  AUTH_JWKS_URL: "https://issuer.example/.well-known/jwks.json",
} satisfies NodeJS.ProcessEnv;

function mine(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0])).filter((m) => m.includes("API_LISTEN_HOST"));
}

describe("API_LISTEN_HOST", () => {
  it("defaults to 0.0.0.0 with no warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig(base).API_LISTEN_HOST).toBe("0.0.0.0");
    expect(mine(warn)).toEqual([]);
  });

  it.each([["::"], ["0.0.0.0"], ["127.0.0.1"], ["::1"], ["fd12:3456:789a::1"]])(
    "accepts the IP literal %s",
    (host) => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      expect(loadRuntimeConfig({ ...base, API_LISTEN_HOST: host }).API_LISTEN_HOST).toBe(host);
      expect(mine(warn)).toEqual([]);
    },
  );

  it("trims surrounding whitespace", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig({ ...base, API_LISTEN_HOST: " :: " }).API_LISTEN_HOST).toBe("::");
  });

  it.each([[""], ["   "]])("treats %j as unset: default, no crash", (value) => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig({ ...base, API_LISTEN_HOST: value }).API_LISTEN_HOST).toBe("0.0.0.0");
    expect(mine(warn)).toEqual([]);
  });

  it.each([
    ["example.com"],
    ["localhost"],
    ["999.1.1.1"],
    ["not a host"],
    ["http://0.0.0.0"],
    ["::g"],
  ])("treats the invalid value %j as the default with ONE warning, and does not throw", (value) => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const config = loadRuntimeConfig({ ...base, API_LISTEN_HOST: value });
    expect(config.API_LISTEN_HOST).toBe("0.0.0.0");
    const warnings = mine(warn);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/IPv4 or IPv6 address/);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(value === "" ? "\u0000" : value);
  });
});
