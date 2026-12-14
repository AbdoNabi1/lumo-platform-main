import { describe, expect, it } from "vitest";
import { loadRuntimeConfig } from "./config";

// Fake local values, nothing real.
const base = {
  DATABASE_URL: "postgresql://u:***@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  APP_ENV: "local",
} satisfies NodeJS.ProcessEnv;

const flag = (value?: string): boolean =>
  loadRuntimeConfig({
    ...base,
    ...(value === undefined ? {} : { PARTIAL_FULFILLMENT_ENABLED: value }),
  }).PARTIAL_FULFILLMENT_ENABLED;

describe("PARTIAL_FULFILLMENT_ENABLED (wave 3b-1b-2)", () => {
  it("defaults to false when absent", () => {
    expect.hasAssertions();
    expect(flag()).toBe(false);
  });

  it("is true only for the word `true`, ignoring case and surrounding spaces", () => {
    expect.hasAssertions();
    for (const value of ["true", "TRUE", "True", " true ", "\ttrue\n"]) {
      expect(flag(value)).toBe(true);
    }
  });

  it("stays off for everything else (fail-safe): 1, on, yes, false, empty, typos", () => {
    expect.hasAssertions();
    for (const value of ["1", "on", "yes", "false", "", "ture", "truee", "enabled"]) {
      expect(flag(value)).toBe(false);
    }
  });

  it("is read from the environment passed in, not cached across loads", () => {
    expect.hasAssertions();
    expect(flag("true")).toBe(true);
    expect(flag("false")).toBe(false);
  });
});
