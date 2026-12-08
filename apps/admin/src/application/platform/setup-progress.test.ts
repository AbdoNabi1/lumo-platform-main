import { describe, expect, it } from "vitest";
import { ok, unavailable, type MerchantFacts } from "./merchant-facts";
import { computeSetupProgress, type SetupStep } from "./setup-progress";

const facts = (over: Partial<MerchantFacts> = {}): MerchantFacts => ({
  siteType: ok("store"),
  currency: ok("EGP"),
  timezone: ok("Africa/Cairo"),
  staffCount: ok(1),
  lastStaffSignInAt: ok(null),
  ordersPlaced: ok(1),
  lastOrderAt: ok(null),
  productCount: ok(1),
  customerCount: ok(0),
  enabledPaymentMethods: ok(["cod"]),
  enabledCarriers: ok([]),
  themePublished: ok(false),
  shippingZoneCount: ok(1),
  customDomainVerified: ok(true),
  ...over,
});

const brief = (steps: readonly SetupStep[]): readonly string[] =>
  steps.map((step) =>
    step.reason === null ? `${step.id}:${step.state}` : `${step.id}:${step.state}:${step.reason}`,
  );

const THEME = "theme:unknown:not_tracked";

describe("computeSetupProgress", () => {
  it("T1: a complete store is 5 of 5 with the theme step untracked", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts());
    expect(result.siteType).toBe("store");
    expect(brief(result.steps)).toEqual([
      "product:done",
      "shipping:done",
      "payments:done",
      THEME,
      "domain:done",
      "order:done",
    ]);
    expect([result.done, result.total]).toEqual([5, 5]);
  });

  it("T2: no products leaves only the product step not done", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts({ productCount: ok(0) }));
    expect(brief(result.steps)).toEqual([
      "product:not_done",
      "shipping:done",
      "payments:done",
      THEME,
      "domain:done",
      "order:done",
    ]);
    expect([result.done, result.total]).toEqual([4, 5]);
  });

  it("T3: zero zones, no methods, no verified custom domain and no orders are four not_done", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(
      facts({
        shippingZoneCount: ok(0),
        enabledPaymentMethods: ok([]),
        customDomainVerified: ok(false),
        ordersPlaced: ok(0),
      }),
    );
    expect(brief(result.steps)).toEqual([
      "product:done",
      "shipping:not_done",
      "payments:not_done",
      THEME,
      "domain:not_done",
      "order:not_done",
    ]);
    expect([result.done, result.total]).toEqual([1, 5]);
  });

  it.each([
    ["T4", "productCount", unavailable("read_failed"), "product:unknown:read_failed"],
    [
      "T5",
      "enabledPaymentMethods",
      unavailable("not_configured"),
      "payments:unknown:not_configured",
    ],
    ["T6", "customDomainVerified", unavailable("read_failed"), "domain:unknown:read_failed"],
    ["T7", "ordersPlaced", unavailable("read_failed"), "order:unknown:read_failed"],
  ] as const)("%s: an unavailable %s is unknown and not counted", (_id, key, fact, expected) => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts({ [key]: fact }));
    expect(brief(result.steps)).toContain(expected);
    expect(brief(result.steps).filter((line) => line.includes(":unknown:"))).toHaveLength(2);
    expect([result.done, result.total]).toEqual([4, 4]);
  });

  it("T8: a lead site has theme and domain only", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts({ siteType: ok("lead_site") }));
    expect(result.siteType).toBe("lead_site");
    expect(brief(result.steps)).toEqual([THEME, "domain:done"]);
    expect([result.done, result.total]).toEqual([1, 1]);
  });

  it("T9: a lead site without a verified custom domain is 0 of 1", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(
      facts({ siteType: ok("lead_site"), customDomainVerified: ok(false) }),
    );
    expect(brief(result.steps)).toEqual([THEME, "domain:not_done"]);
    expect([result.done, result.total]).toEqual([0, 1]);
  });

  it("T10: an unreadable site type gives no steps and a null layout", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts({ siteType: unavailable("not_configured") }));
    expect(result).toEqual({ siteType: null, steps: [], done: 0, total: 0 });
  });

  it("T11: a published theme does not complete the theme step", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(facts({ themePublished: ok(true) }));
    expect(brief(result.steps)).toContain(THEME);
    expect(result).toEqual(computeSetupProgress(facts()));
  });

  it("T12: every readable step unavailable lists five unknown and counts none", () => {
    expect.hasAssertions();
    const result = computeSetupProgress(
      facts({
        productCount: unavailable("read_failed"),
        shippingZoneCount: unavailable("read_failed"),
        enabledPaymentMethods: unavailable("read_failed"),
        customDomainVerified: unavailable("read_failed"),
        ordersPlaced: unavailable("read_failed"),
      }),
    );
    expect(result.steps.every((step) => step.state === "unknown")).toBe(true);
    expect(brief(result.steps)).toEqual([
      "product:unknown:read_failed",
      "shipping:unknown:read_failed",
      "payments:unknown:read_failed",
      THEME,
      "domain:unknown:read_failed",
      "order:unknown:read_failed",
    ]);
    expect([result.done, result.total]).toEqual([0, 0]);
  });

  it("T13: a deeply frozen input neither throws nor changes", () => {
    expect.hasAssertions();
    const input = facts({ enabledPaymentMethods: ok(Object.freeze(["cod"])) });
    for (const fact of Object.values(input)) Object.freeze(fact);
    Object.freeze(input);
    const before = JSON.stringify(input);
    expect(() => computeSetupProgress(input)).not.toThrow();
    expect(JSON.stringify(input)).toBe(before);
  });
});
