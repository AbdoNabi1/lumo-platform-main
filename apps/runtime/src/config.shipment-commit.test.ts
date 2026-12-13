import { logger } from "@platform/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig } from "./config";

/**
 * Wave 3b-1b-1: `SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS` paces the worker's shipment-commit reconciler. It is a NEW
 * optional variable, so — same lesson as the O15 incident and the tracking intervals — a mis-set value must never take
 * the worker down at boot: it falls back to the default with ONE warning that names the variable and the rule.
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

const NAME = "SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS";

function warnings(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((call) => String(call[0]));
}

describe(NAME, () => {
  it("defaults to ten minutes, with no warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    expect(loadRuntimeConfig(base).SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS).toBe(600_000);
    expect(warnings(warn).filter((m) => m.includes(NAME))).toEqual([]);
  });

  it("keeps a valid value, including the one-minute floor", () => {
    expect(
      loadRuntimeConfig({ ...base, [NAME]: "60000" }).SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS,
    ).toBe(60_000);
    expect(
      loadRuntimeConfig({ ...base, [NAME]: "900000" }).SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS,
    ).toBe(900_000);
  });

  it.each(["", "abc", "59999", "1.5", "-5", "0"])(
    "falls back to the default for %j and warns once with the rule (never crashes boot)",
    (value) => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      expect(
        loadRuntimeConfig({ ...base, [NAME]: value }).SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS,
      ).toBe(600_000);
      const mine = warnings(warn).filter((m) => m.includes(NAME));
      expect(mine).toHaveLength(1);
      expect(mine[0]).toContain("60000");
      expect(mine[0]).not.toContain(`"${value}"`);
    },
  );
});
