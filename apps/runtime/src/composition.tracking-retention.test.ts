import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRuntimeCore, buildTrackingRetention, type RuntimeCore } from "./composition";
import { loadRuntimeConfig } from "./config";

/**
 * Whole-branch review A3: the privacy retention is independent of `TRACKING_INGEST_ENABLED`. After a deployment
 * ran with ingest on, turning it off must not stop the 90-day network redaction or the 400-day expiry of what was
 * stored meanwhile — and the retention builder must not create the ingest machinery (tenant runtimes, registry
 * watchers, consumers) to do it. A table that is not there yet fails inside the pass and is counted, never thrown.
 */
beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const BASE_ENV = {
  DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
  REDIS_URL: "redis://localhost:6379",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  APP_ENV: "local",
} as NodeJS.ProcessEnv;

/**
 * A database on which every table is missing (a deployment ahead of its migration). Every access is recorded, so the
 * test can see which tables the retention touched — and which (the registry the ingest watchers poll) it did not.
 */
function databaseWithoutTables(): { prisma: RuntimeCore["prisma"]; touched: string[] } {
  const touched: string[] = [];
  const missing = (what: string) => (): Promise<never> => {
    touched.push(what);
    return Promise.reject(new Error(`relation for ${what} does not exist`));
  };
  const handler: ProxyHandler<object> = {
    get: (_target, property) => {
      const name = String(property);
      if (name === "then") return undefined;
      if (name.startsWith("$")) return missing(name);
      return new Proxy({}, { get: (_t, method) => missing(`${name}.${String(method)}`) });
    },
  };
  return { prisma: new Proxy({}, handler) as RuntimeCore["prisma"], touched };
}

describe.each([
  ["on", "on"],
  ["off", "off"],
])("the retention pass with TRACKING_INGEST_ENABLED=%s", (_label, flag) => {
  it("is built either way, runs, and reports a missing table as an errored step instead of throwing", async () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...BASE_ENV, TRACKING_INGEST_ENABLED: flag }),
    );
    const { prisma, touched } = databaseWithoutTables();
    const run = buildTrackingRetention({ ...core, prisma } as RuntimeCore);

    expect(typeof run).toBe("function");
    const report = await run();

    expect(report.errored).toBeGreaterThan(0);
    expect(report.profilesDeleted + report.eventsRedacted + report.snapshotsRedacted).toBe(0);
    expect(touched.length).toBeGreaterThan(0);
    // lazy: nothing of the ingest side is reached — no registry, no connection, no retry or processed-event table
    expect(touched.join("\n")).not.toMatch(
      /registry|trackingRegistry|adPlatform|deliveryRetry|processed/i,
    );
  });
});

describe("retention is independent of the ingest switch (A3)", () => {
  it("the ingest builders stay off while the retention builder is on, in the same config", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...BASE_ENV, TRACKING_INGEST_ENABLED: "off" }),
    );
    expect(core.config.TRACKING_INGEST_ENABLED).toBe(false);
    expect(typeof buildTrackingRetention(core)).toBe("function");
  });
});
