import { logger } from "@platform/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeCore } from "./composition";
import { loadRuntimeConfig } from "./config";

/**
 * Whole-branch review A2: an optional tracking secret that is ALL WHITESPACE is long enough for the schema, but
 * `KeyAliasRegistry.set` refuses a blank key reference — so it used to abort `buildRuntimeCore`, i.e. take both the
 * API and the worker down at boot, for an optional provider feature. These tests cover the seam the parser tests
 * miss: the parsed config is handed to the real core composition and boot must not throw.
 */
beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const validEnv = {
  APP_ENV: "local",
  DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
  REDIS_URL: "redis://localhost:6379",
  KAFKA_BROKERS: "localhost:19092",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  KETO_WRITE_URL: "https://keto.morbeh.local:4467",
  KRATOS_PUBLIC_URL: "https://kratos.morbeh.local:4433",
  KRATOS_ADMIN_URL: "https://kratos.morbeh.local:4434",
} as NodeJS.ProcessEnv;

const REAL_KEK = "a-runtime-test-kek-ref-0123456789-abcdef";

function warnings(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}

describe("an all-whitespace optional secret never aborts core composition (A2)", () => {
  it.each([
    ["spaces", " ".repeat(40)],
    ["tabs and newlines", "\t\n\r\n ".repeat(10)],
    ["exactly 32 spaces", " ".repeat(32)],
    ["non-breaking and ideographic spaces", "\u00a0\u3000".repeat(20)],
  ])(
    "%s as the ad platform KEK: boot builds the core, the vault stays off, one name-only warning",
    (_label, blank) => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      const config = loadRuntimeConfig({ ...validEnv, AD_PLATFORM_CREDENTIALS_KEK_REF: blank });
      expect(config.AD_PLATFORM_CREDENTIALS_KEK_REF).toBeUndefined();

      const core = buildRuntimeCore(config);

      expect(core.adPlatformCredentialVault).toBeUndefined();
      const mine = warnings(warn).filter((message) =>
        message.includes("AD_PLATFORM_CREDENTIALS_KEK_REF"),
      );
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatch(/only whitespace/);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(blank);
    },
  );

  it("an all-whitespace edge secret is discarded the same way (collect stays NOT_CONFIGURED)", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const config = loadRuntimeConfig({ ...validEnv, TRACKING_EDGE_SECRET: " ".repeat(64) });
    expect(config.TRACKING_EDGE_SECRET).toBeUndefined();
    expect(() => buildRuntimeCore(config)).not.toThrow();
    expect(
      warnings(warn).filter((message) => message.includes("TRACKING_EDGE_SECRET")),
    ).toHaveLength(1);
  });

  it("every optional tracking variable blank at once still boots", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const config = loadRuntimeConfig({
      ...validEnv,
      AD_PLATFORM_CREDENTIALS_KEK_REF: " ".repeat(48),
      TRACKING_EDGE_SECRET: "\t".repeat(48),
      TRACKING_GEO_DB_PATH: "",
    });
    expect(() => buildRuntimeCore(config)).not.toThrow();
  });

  it("a REAL key with surrounding whitespace keeps its exact bytes: it is neither trimmed nor dropped", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const padded = `  ${REAL_KEK}\n`;
    const config = loadRuntimeConfig({
      ...validEnv,
      AD_PLATFORM_CREDENTIALS_KEK_REF: padded,
      TRACKING_EDGE_SECRET: `\t${"e".repeat(40)} `,
    });
    expect(config.AD_PLATFORM_CREDENTIALS_KEK_REF).toBe(padded);
    expect(config.TRACKING_EDGE_SECRET).toBe(`\t${"e".repeat(40)} `);
    expect(buildRuntimeCore(config).adPlatformCredentialVault?.backing).toBe("real");
    expect(warnings(warn).filter((message) => /KEK_REF|EDGE_SECRET/.test(message))).toEqual([]);
  });

  it("documents why the parser must drop it: handed straight to the composition, a blank reference throws", () => {
    const config = loadRuntimeConfig({ ...validEnv, AD_PLATFORM_CREDENTIALS_KEK_REF: REAL_KEK });
    expect(() =>
      buildRuntimeCore({ ...config, AD_PLATFORM_CREDENTIALS_KEK_REF: " ".repeat(40) }),
    ).toThrow(/kekRef is required/);
  });
});
