import { describe, expect, it } from "vitest";
import { trackingEnvWarnings } from "./tracking-env-warnings";

const SECRET = "edge-secret-for-tests-".padEnd(40, "0");

describe("trackingEnvWarnings (logged once at boot; the storefront never refuses to start over these)", () => {
  it("says nothing for unset, valid and blank values", () => {
    expect(trackingEnvWarnings({})).toEqual([]);
    expect(
      trackingEnvWarnings({ TRACKING_EDGE_SECRET: SECRET, STOREFRONT_TRUSTED_PROXIES: "2" }),
    ).toEqual([]);
    expect(trackingEnvWarnings({ STOREFRONT_TRUSTED_PROXIES: "  " })).toEqual([]);
  });

  it("names TRACKING_EDGE_SECRET and the rule when it is empty or shorter than 32 bytes, never the value", () => {
    for (const value of ["", "too-short-secret-value"]) {
      const warnings = trackingEnvWarnings({ TRACKING_EDGE_SECRET: value });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("TRACKING_EDGE_SECRET");
      expect(warnings[0]).toMatch(/at least 32/);
      if (value !== "") expect(warnings[0]).not.toContain(value);
    }
  });

  it("names STOREFRONT_TRUSTED_PROXIES and the default when it is malformed or above the cap", () => {
    for (const value of ["many", "-1", "1.5", "100"]) {
      const warnings = trackingEnvWarnings({ STOREFRONT_TRUSTED_PROXIES: value });
      expect(warnings, value).toHaveLength(1);
      expect(warnings[0]).toContain("STOREFRONT_TRUSTED_PROXIES");
      expect(warnings[0]).not.toContain(value);
    }
    expect(trackingEnvWarnings({ STOREFRONT_TRUSTED_PROXIES: "9" })[0]).toMatch(/at most 8/);
    expect(trackingEnvWarnings({ STOREFRONT_TRUSTED_PROXIES: "many" })[0]).toMatch(/default of 1/);
  });

  it("reports each mis-set variable once", () => {
    expect(
      trackingEnvWarnings({ TRACKING_EDGE_SECRET: "", STOREFRONT_TRUSTED_PROXIES: "x" }),
    ).toHaveLength(2);
  });
});
