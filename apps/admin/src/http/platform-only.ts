import type { RouteDefinition, TransportResponse } from "@platform/http";
import { AuthorizationError } from "@platform/utils";

export const PLATFORM_MODE_OFF_CODE = "PLATFORM_MODE_OFF" as const;
export const PLATFORM_MODE_OFF_RESPONSE: TransportResponse = Object.freeze({
  status: 503,
  body: Object.freeze({
    code: PLATFORM_MODE_OFF_CODE,
    message:
      "Platform administration is only available when the platform runs in multi-store mode.",
    retryable: false,
    fields: Object.freeze([]),
  }),
});
export const PLATFORM_ONLY_FORBIDDEN_MESSAGE =
  "Platform administration is restricted to platform staff; this tenant may not use it.";

const STRICT_PLATFORM_ROUTES = new WeakSet<object>();

export function isPlatformOnlyStrict(route: RouteDefinition): boolean {
  return STRICT_PLATFORM_ROUTES.has(route);
}

export function isPlatformPath(path: string): boolean {
  return path === "/platform" || path.startsWith("/platform/");
}

export function unpinnedPlatformRoutes(routes: readonly RouteDefinition[]): readonly string[] {
  return routes
    .filter((route) => isPlatformPath(route.path) && !isPlatformOnlyStrict(route))
    .map((route) => `${route.method} ${route.path}`);
}

/** Fail closed without a platform scope, before invoking the wrapped handler. */
export function platformOnlyStrict(
  routes: readonly RouteDefinition[],
  platformTenantId: string | undefined,
): readonly RouteDefinition[] {
  return routes.map((route) => {
    const wrapped: RouteDefinition = {
      ...route,
      handle: (args) => {
        if (platformTenantId === undefined) return Promise.resolve(PLATFORM_MODE_OFF_RESPONSE);
        if (platformTenantId === "" || args.context.tenantId !== platformTenantId) {
          return Promise.reject(new AuthorizationError(PLATFORM_ONLY_FORBIDDEN_MESSAGE));
        }
        return route.handle(args);
      },
    };
    STRICT_PLATFORM_ROUTES.add(wrapped);
    return wrapped;
  });
}
