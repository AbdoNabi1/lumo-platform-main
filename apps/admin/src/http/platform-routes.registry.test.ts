import { describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { defineRoute } from "@platform/http";
import { wireAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { isPlatformPath, platformOnlyStrict, unpinnedPlatformRoutes } from "./platform-only";

const admin = wireAdmin({
  serializer: new InMemoryEventSerializer(),
  idGenerator: { generate: () => "id" },
  clock: { now: () => new Date("2026-01-01T00:00:00Z") },
});
const single = adminRoutes(admin);
const multi = adminRoutes(admin, { tenancyPinnedTo: "tenant-local" });
const fake = defineRoute({
  method: "GET",
  path: "/platform/x",
  version: 1,
  permission: "platform:read",
  summary: "probe",
  schema: {},
  handle: () => Promise.resolve({ status: 200, body: {} }),
});

describe("platform route registry", () => {
  it("strictly pins every platform route in both modes", () => {
    expect(unpinnedPlatformRoutes(single)).toEqual([]);
    expect(unpinnedPlatformRoutes(multi)).toEqual([]);
  });
  it("detects an unpinned route", () =>
    expect(unpinnedPlatformRoutes([...multi, fake])).toEqual(["GET /platform/x"]));
  it("accepts a pinned route", () =>
    expect(
      unpinnedPlatformRoutes([...multi, ...platformOnlyStrict([fake], "tenant-local")]),
    ).toEqual([]));
  it("does not register the retired endpoint", () =>
    expect([...single, ...multi].some((route) => route.path === "/platform/kpis")).toBe(false));
  it("does not register the retired permission", () =>
    expect(
      [...single, ...multi].some((route) => route.permission === "platform-console:kpis:read"),
    ).toBe(false));
  it("leaves platform billing outside the platform family", () =>
    expect(
      single.filter((route) => route.path.startsWith("/platform-billing/")).length,
    ).toBeGreaterThan(0));
  it("requires platform read permission on platform routes", () =>
    expect(
      [...single, ...multi]
        .filter((route) => isPlatformPath(route.path))
        .every((route) => route.permission === "platform:read"),
    ).toBe(true));
  it("registers exactly the three platform reads, each once, in both modes", () => {
    expect.hasAssertions();
    const expected = [
      "GET /platform/merchants",
      "GET /platform/merchants/:merchantId",
      "GET /platform/overview",
    ];
    for (const routes of [single, multi]) {
      const platform = routes.filter((route) => isPlatformPath(route.path));
      expect(platform.map((route) => `${route.method} ${route.path}`).sort()).toEqual(expected);
    }
  });
  it("does not wire the retired controller", () => expect("platformConsole" in admin).toBe(false));
});
