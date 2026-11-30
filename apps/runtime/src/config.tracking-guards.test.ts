import { logger } from "@platform/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig } from "./config";

/**
 * Release hardening (same family as the O15 incident, 42d80f4a): a mis-set NEW tracking variable must never
 * take the API or the worker down at boot. It is treated as unset (the feature stays off, exactly as when the
 * variable is absent) and ONE warning names the variable and the rule, never the value. Pre-existing production
 * variables keep their strict validation.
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

const SECRET_VALUE = "s3cr3t-value-that-must-never-be-logged";

function warnings(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}

describe.each(["TRACKING_EDGE_SECRET", "AD_PLATFORM_CREDENTIALS_KEK_REF"] as const)(
  "%s never crashes boot",
  (name) => {
    it("is undefined when unset, with no warning", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      expect(loadRuntimeConfig(base)[name]).toBeUndefined();
      expect(warnings(warn).filter((m) => m.includes(name))).toEqual([]);
    });

    it("treats an EMPTY value as unset and warns once, naming the variable and the rule", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const config = loadRuntimeConfig({ ...base, [name]: "" });
      expect(config[name]).toBeUndefined();
      const mine = warnings(warn).filter((m) => m.includes(name));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatch(/at least 32/);
    });

    it("treats a value shorter than 32 characters as unset and never logs the value", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const config = loadRuntimeConfig({ ...base, [name]: SECRET_VALUE.slice(0, 31) });
      expect(config[name]).toBeUndefined();
      const all = JSON.stringify(warn.mock.calls);
      expect(warnings(warn).filter((m) => m.includes(name))).toHaveLength(1);
      expect(all).not.toContain(SECRET_VALUE.slice(0, 31));
    });

    it.each([[" ".repeat(32)], [" ".repeat(80)], ["\t\r\n ".repeat(12)], ["\u00a0".repeat(40)]])(
      "treats an all-whitespace value (%j) as unset and warns once, name and rule only",
      (blank) => {
        const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
        const config = loadRuntimeConfig({ ...base, [name]: blank });
        expect(config[name]).toBeUndefined();
        const mine = warnings(warn).filter((m) => m.includes(name));
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatch(/only whitespace/);
        expect(JSON.stringify(warn.mock.calls)).not.toContain(JSON.stringify(blank).slice(1, -1));
      },
    );

    it("never trims a usable value: surrounding whitespace is kept byte for byte", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const value = ` \t${"k".repeat(32)}\n `;
      expect(loadRuntimeConfig({ ...base, [name]: value })[name]).toBe(value);
      expect(warnings(warn).filter((m) => m.includes(name))).toEqual([]);
    });

    it("accepts exactly 32 characters, without a warning", () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const value = "k".repeat(32);
      expect(loadRuntimeConfig({ ...base, [name]: value })[name]).toBe(value);
      expect(warnings(warn).filter((m) => m.includes(name))).toEqual([]);
    });
  },
);

describe("TRACKING_GEO_DB_PATH", () => {
  it("an empty value is unset (geo off) with one warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig({ ...base, TRACKING_GEO_DB_PATH: "" }).TRACKING_GEO_DB_PATH).toBe(
      undefined,
    );
    expect(warnings(warn).filter((m) => m.includes("TRACKING_GEO_DB_PATH"))).toHaveLength(1);
  });

  it("a path is kept", () => {
    expect(
      loadRuntimeConfig({ ...base, TRACKING_GEO_DB_PATH: "/data/geo.mmdb" }).TRACKING_GEO_DB_PATH,
    ).toBe("/data/geo.mmdb");
  });
});

describe.each([
  ["TRACKING_RETRY_SWEEP_INTERVAL_MS", 1_000, 60_000],
  ["TRACKING_RETENTION_INTERVAL_MS", 60_000, 21_600_000],
  ["TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE", 1, 3_000],
] as const)("%s falls back to its default instead of crashing", (name, min, fallback) => {
  it("uses the default when unset, with no warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig(base)[name]).toBe(fallback);
    expect(warnings(warn).filter((m) => m.includes(name))).toEqual([]);
  });

  it.each(["", "abc", String(min - 1), "1.5", "-5"])(
    "uses the default for %j and warns once with the rule",
    (value) => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      expect(loadRuntimeConfig({ ...base, [name]: value })[name]).toBe(fallback);
      const mine = warnings(warn).filter((m) => m.includes(name));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toContain(String(min));
    },
  );

  it("keeps a valid value", () => {
    expect(loadRuntimeConfig({ ...base, [name]: String(min + 7) })[name]).toBe(min + 7);
  });
});

describe("pre-existing production variables stay strict", () => {
  it("a short PAYMENT_CREDENTIALS_KEK_REF still refuses boot", () => {
    expect(() => loadRuntimeConfig({ ...base, PAYMENT_CREDENTIALS_KEK_REF: "short" })).toThrow(
      /PAYMENT_CREDENTIALS_KEK_REF/,
    );
  });

  it("a short SHIPPING_CREDENTIALS_KEK_REF still refuses boot", () => {
    expect(() => loadRuntimeConfig({ ...base, SHIPPING_CREDENTIALS_KEK_REF: "short" })).toThrow(
      /SHIPPING_CREDENTIALS_KEK_REF/,
    );
  });

  it("a bad RATE_LIMIT_PER_MINUTE still refuses boot", () => {
    expect(() => loadRuntimeConfig({ ...base, RATE_LIMIT_PER_MINUTE: "0" })).toThrow(
      /RATE_LIMIT_PER_MINUTE/,
    );
  });
});

describe("boot with every new variable mis-set at once", () => {
  it("does not throw and every tracking feature stays off or at its default", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const config = loadRuntimeConfig({
      ...base,
      TRACKING_EDGE_SECRET: "",
      AD_PLATFORM_CREDENTIALS_KEK_REF: "short",
      TRACKING_GEO_DB_PATH: "",
      TRACKING_RETRY_SWEEP_INTERVAL_MS: "fast",
      TRACKING_RETENTION_INTERVAL_MS: "5",
      TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE: "lots",
    });
    expect(config.TRACKING_EDGE_SECRET).toBeUndefined();
    expect(config.AD_PLATFORM_CREDENTIALS_KEK_REF).toBeUndefined();
    expect(config.TRACKING_GEO_DB_PATH).toBeUndefined();
    expect(config.TRACKING_RETRY_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(config.TRACKING_RETENTION_INTERVAL_MS).toBe(21_600_000);
    expect(config.TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE).toBe(3_000);
  });
});
