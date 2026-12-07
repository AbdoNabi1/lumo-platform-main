import { describe, expect, it, vi } from "vitest";
import { defineRoute, type RouteDefinition } from "@platform/http";
import { AuthorizationError } from "@platform/utils";
import {
  isPlatformOnlyStrict,
  isPlatformPath,
  PLATFORM_MODE_OFF_RESPONSE,
  PLATFORM_ONLY_FORBIDDEN_MESSAGE,
  platformOnlyStrict,
  unpinnedPlatformRoutes,
} from "./platform-only";

const PLATFORM = "tenant-local";
const args = (tenantId: string) =>
  ({ body: undefined, params: {}, query: {}, context: { tenantId } }) as never;
const makeProbe = () => {
  const handler = vi.fn((_input: Parameters<RouteDefinition["handle"]>[0]) =>
    Promise.resolve({ status: 200, body: { ok: true } }),
  );
  const route = defineRoute({
    method: "GET",
    path: "/platform/probe",
    version: 1,
    permission: "platform:read",
    summary: "probe",
    schema: {},
    handle: handler,
  });
  return { handler, route };
};

describe("platformOnlyStrict", () => {
  it.each([PLATFORM, "t-merchant"])(
    "returns mode off without calling handler for %s",
    async (tenantId) => {
      const { route, handler } = makeProbe();
      const wrapped = platformOnlyStrict([route], undefined)[0]!;
      expect(await wrapped.handle(args(tenantId))).toBe(PLATFORM_MODE_OFF_RESPONSE);
      expect(PLATFORM_MODE_OFF_RESPONSE).toMatchObject({
        status: 503,
        body: { code: "PLATFORM_MODE_OFF", retryable: false, fields: [] },
      });
      expect(handler).not.toHaveBeenCalled();
    },
  );
  it("rejects a merchant with the expected authorization error", async () => {
    const { route, handler } = makeProbe();
    const result = platformOnlyStrict([route], PLATFORM)[0]!.handle(args("t-merchant"));
    await expect(result).rejects.toBeInstanceOf(AuthorizationError);
    await expect(result).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: PLATFORM_ONLY_FORBIDDEN_MESSAGE,
    });
    expect(handler).not.toHaveBeenCalled();
  });
  it("delegates with identical arguments", async () => {
    const { route, handler } = makeProbe();
    const input = args(PLATFORM);
    await expect(platformOnlyStrict([route], PLATFORM)[0]!.handle(input)).resolves.toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toBe(input);
  });
  it.each(["", "t-merchant"])("rejects empty deployment id for %s", async (tenantId) => {
    const { route, handler } = makeProbe();
    await expect(platformOnlyStrict([route], "")[0]!.handle(args(tenantId))).rejects.toBeInstanceOf(
      AuthorizationError,
    );
    expect(handler).not.toHaveBeenCalled();
  });
  it("marks new routes but not inputs or copies", () => {
    const { route } = makeProbe();
    const wrapped = platformOnlyStrict([route], PLATFORM)[0]!;
    expect(wrapped).not.toBe(route);
    expect(isPlatformOnlyStrict(wrapped)).toBe(true);
    expect(isPlatformOnlyStrict(route)).toBe(false);
    expect(isPlatformOnlyStrict({ ...wrapped })).toBe(false);
  });
  it("preserves route metadata", () => {
    const { route } = makeProbe();
    const wrapped = platformOnlyStrict([route], PLATFORM)[0]!;
    for (const key of ["method", "path", "version", "permission", "summary", "schema"] as const)
      expect(wrapped[key]).toBe(route[key]);
  });
  it("wraps and delegates each route separately", async () => {
    const a = makeProbe();
    const b = makeProbe();
    const wrapped = platformOnlyStrict([a.route, b.route], PLATFORM);
    expect(wrapped).toHaveLength(2);
    expect(wrapped.every(isPlatformOnlyStrict)).toBe(true);
    await wrapped[0]!.handle(args(PLATFORM));
    await wrapped[1]!.handle(args(PLATFORM));
    expect(a.handler).toHaveBeenCalledTimes(1);
    expect(b.handler).toHaveBeenCalledTimes(1);
  });
  it("accepts an empty route list", () => expect(platformOnlyStrict([], PLATFORM)).toEqual([]));
  it("reports unmarked platform routes", () => {
    const { route } = makeProbe();
    expect(unpinnedPlatformRoutes([route, ...platformOnlyStrict([route], PLATFORM)])).toEqual([
      "GET /platform/probe",
    ]);
  });
  it("ignores non-platform routes", () => {
    const { route } = makeProbe();
    expect(
      unpinnedPlatformRoutes(
        ["/platform-billing/paymob/card-token", "/tenants", "/products"].map((path) => ({
          ...route,
          path,
        })),
      ),
    ).toEqual([]);
  });
  it("recognizes only the exact platform path family", () => {
    for (const path of ["/platform", "/platform/x", "/platform/"])
      expect(isPlatformPath(path)).toBe(true);
    for (const path of ["/platform-billing/x", "/platforms", "/"])
      expect(isPlatformPath(path)).toBe(false);
  });
});
