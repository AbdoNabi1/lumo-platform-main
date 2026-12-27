import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { expect, it } from "vitest";
import { wireAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";

/**
 * Keeping the claim of a request whose answer could not be stored blocks the key for a day. That is
 * right only where running the request again would do its work twice and nothing else would notice:
 * every route asking for it is listed here.
 */
const clock: Clock = { now: () => new Date("2026-10-11T00:00:00.000Z") };
const idGenerator: IdGenerator = { generate: () => crypto.randomUUID() };

it("only the stock transfer keeps its claim when its answer cannot be stored", () => {
  const admin = wireAdmin({ serializer: new InMemoryEventSerializer(), idGenerator, clock });
  // Every option that adds routes; building the table calls none of them.
  const unused = {} as never;
  const routes = adminRoutes(admin, {
    tenancyPinnedTo: "platform",
    platformTenantId: "platform",
    rateLimiter: unused,
    trackingEdge: unused,
    trackingBlockedIps: unused,
    trackingSettings: unused,
    adPlatformTestEvents: unused,
    trackingAttributionSnapshots: unused,
  });

  expect(routes.length).toBeGreaterThan(adminRoutes(admin).length);
  expect(
    routes
      .filter((route) => route.keepClaimWhenUnstored === true)
      .map((route) => `${route.method} ${route.path}`),
  ).toEqual(["POST /inventory/transfer"]);
});
