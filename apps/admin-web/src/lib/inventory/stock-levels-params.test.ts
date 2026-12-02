import { beforeEach, describe, expect, it } from "vitest";
import {
  hasStockFilters,
  isTrackedOnly,
  selectedLocationOf,
  stockLevelsQueryFrom,
  stockLevelsSuspenseKey,
  withParams,
} from "./stock-levels-params";

beforeEach(() => {
  expect.hasAssertions();
});

describe("stock levels URL mapping", () => {
  it("q→query, location→warehouseId, tracked→tracked=true, after→after", () => {
    expect(
      stockLevelsQueryFrom({ q: "  blue tee ", location: "w1", tracked: "true", after: "v9" }),
    ).toEqual({ first: 50, after: "v9", query: "blue tee", warehouseId: "w1", tracked: true });
  });

  it("omits blank values and a tracked value that is not exactly true", () => {
    expect(stockLevelsQueryFrom({ q: "  ", location: "", tracked: "false" })).toEqual({
      first: 50,
    });
    expect(stockLevelsQueryFrom({ tracked: "1" })).toEqual({ first: 50 });
    expect(isTrackedOnly({ tracked: "true" })).toBe(true);
    expect(isTrackedOnly({ tracked: "TRUE" })).toBe(false);
  });

  it("takes the first value of a repeated parameter", () => {
    expect(stockLevelsQueryFrom({ q: ["tee", "mug"] }).query).toBe("tee");
    expect(selectedLocationOf({ location: ["w2", "w1"] })).toBe("w2");
    expect(selectedLocationOf({})).toBeNull();
  });

  it("tells a filtered list from the unfiltered library (after and stack are not filters)", () => {
    expect(hasStockFilters({})).toBe(false);
    expect(hasStockFilters({ after: "v1", stack: "a,b" })).toBe(false);
    expect(hasStockFilters({ q: "x" })).toBe(true);
    expect(hasStockFilters({ location: "w1" })).toBe(true);
    expect(hasStockFilters({ tracked: "true" })).toBe(true);
  });

  it("every filter, location and page change changes the Suspense key", () => {
    const base = stockLevelsSuspenseKey({});
    const keys = new Set([
      base,
      stockLevelsSuspenseKey({ q: "a" }),
      stockLevelsSuspenseKey({ location: "w1" }),
      stockLevelsSuspenseKey({ tracked: "true" }),
      stockLevelsSuspenseKey({ after: "v1" }),
      stockLevelsSuspenseKey({ after: "v1", stack: "v0" }),
    ]);
    expect(keys.size).toBe(6);
  });

  it("withParams sets keys, removes blank ones, keeps unrelated params and drops after and stack", () => {
    expect(withParams("q=tee&after=v3&stack=v1,v2&tracked=true", { location: "w1" })).toBe(
      "q=tee&tracked=true&location=w1",
    );
    expect(withParams("q=tee&location=w1", { location: "" })).toBe("q=tee");
    expect(withParams("tracked=true", { tracked: undefined })).toBe("");
    expect(withParams("", { q: "mug" })).toBe("q=mug");
  });
});
