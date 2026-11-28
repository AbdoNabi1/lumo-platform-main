import { describe, expect, it } from "vitest";
import { CONSENT_POLICIES, isConsentPolicy, readExpectedVersion } from "./tracking-settings-model";

describe("tracking settings model", () => {
  it("knows the two consent policies the route accepts", () => {
    expect.hasAssertions();
    expect([...CONSENT_POLICIES]).toEqual(["notice_only", "opt_in"]);
    expect(isConsentPolicy("notice_only")).toBe(true);
    expect(isConsentPolicy("opt_in")).toBe(true);
    expect(isConsentPolicy("opt_out")).toBe(false);
    expect(isConsentPolicy(undefined)).toBe(false);
    expect(isConsentPolicy(null)).toBe(false);
  });

  it("reads the loaded version: digits only, 0 meaning no row yet", () => {
    expect.hasAssertions();
    expect(readExpectedVersion("0")).toBe(0);
    expect(readExpectedVersion("12")).toBe(12);
    for (const bad of [null, "", "-1", "1.5", "abc", "1e3", " 2", "1234567890"]) {
      expect(readExpectedVersion(bad), String(bad)).toBeUndefined();
    }
    expect(readExpectedVersion(new File([], "x"))).toBeUndefined();
  });
});
