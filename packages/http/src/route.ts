import type { z } from "zod";
import type { Permission, Principal } from "@platform/contracts";

/** Everything a handler may use — resolved by middleware BEFORE the handler runs. */
export interface RequestContext {
  readonly tenantId: string;
  readonly principal: Principal;
  readonly requestId: string;
  readonly correlationId: string;
  /**
   * The exact bytes received on the wire, before zod parsing (C2-2). A third-party webhook signs
   * these bytes verbatim — re-serializing the already-parsed `body` can never reproduce them
   * byte-for-byte (key order, whitespace, numeric formatting all vary), so a route verifying a
   * signature MUST use this instead of `JSON.stringify(body)`. Always populated for a JSON request
   * body (`createHttpServer`'s content-type parser captures it before parsing); `undefined` for a
   * request with no body.
   */
  readonly rawBody?: Uint8Array;
  /**
   * The caller's address as the transport sees it (`request.ip`) — for per-address rate limits a
   * public route applies itself. Absent when the transport cannot tell.
   */
  readonly ip?: string;
  /**
   * The raw request headers (C2-2) — needed by any route whose authenticity check is a header a
   * third party sets itself (e.g. `Stripe-Signature`), which by definition cannot be a zod-parsed
   * body field. Fastify's own header value shape (a single value is usually a `string`; a
   * repeated header becomes `string[]`).
   */
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

export interface TransportResponse {
  readonly status: number;
  readonly body: unknown;
  /**
   * G0-3 (launch-readiness review): response headers a transport MUST forward verbatim — today
   * only `retry-after` on the rate-limit 429/503 responses (`createHttpServer`'s rate-limit step).
   * `retryAfterMs` already lived in the JSON body, but a proxy, HTTP client, or SDK reads the
   * standard `Retry-After` header (RFC 9110 §10.2.3), never a body field — without this, every
   * caller retries immediately instead of backing off, which is the opposite of what the 503/429
   * exists to communicate under a real backing-store outage.
   */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * A framework-independent route definition (D-047). The handler receives PARSED input and the
 * request context and returns a transport-neutral response — exactly the shape the existing
 * context controllers already produce, so routes delegate with zero business logic. Fastify,
 * zod parsing, OpenAPI generation, and middleware are wired by `createHttpServer`; nothing in a
 * route definition imports Fastify.
 */
export interface RouteDefinition<TBody = unknown, TParams = unknown, TQuery = unknown> {
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Path WITHOUT the version prefix, e.g. `/products`. */
  readonly path: string;
  /** API version — becomes the `/api/v<n>` prefix and the OpenAPI tag group. */
  readonly version: 1;
  /** Required permission (`"<module>:<action>"`); enforced via the injected guard (ADR-0007/0009).
   * Advisory-only (OpenAPI tagging) when {@link public} is `true` — a public route runs no guard. */
  readonly permission: Permission;
  /** Idempotency-key support for unsafe methods (Sprint 2.3 store; replay via cache). */
  readonly idempotent?: boolean;
  /**
   * What happens to the claim when the handler has answered and the answer cannot be stored.
   * Absent: the claim is released and the request fails, so the client may send it again and the
   * handler runs again. `true`: the handler's answer is returned and the claim kept, so the key
   * runs nothing more until the claim expires. Only for a route that would do its work twice if it
   * ran again: a kept claim also blocks a request that did nothing, such as a refusal, for as long
   * as the claim lives.
   */
  readonly keepClaimWhenUnstored?: boolean;
  /**
   * Phase 9 hardening (public storefront reads): when `true`, the route skips authentication and
   * the permission guard entirely — anonymous traffic is accepted, resolved to a fixed `customer`
   * principal (`id: "public"`, no roles), and rate-limited per caller IP rather than per principal
   * (the default per-principal bucket would otherwise let one visitor's traffic throttle every
   * other visitor of the same tenant). Tenant resolution, validation, and idempotency are
   * unaffected — this is the same pipeline, not a parallel one. Absent ⇒ existing behavior,
   * unchanged (authenticated + guarded), for every route defined before this field existed.
   */
  readonly public?: boolean;
  /**
   * A PUBLIC route's own rate-limit bucket, one window of `HttpServerDeps.rateLimit.windowMs`, counted BEFORE the
   * route's handler runs. When set, the route's calls are counted ONLY there and never in the shared public bucket
   * (`rl:<tenant>:public:<ip>`) that catalog, cart and checkout reads draw on, so a high-volume machine-to-machine
   * route (tracking collect, one call per page view) can never throttle shopping, and exceeding `limit` answers 429
   * for this route alone. Ignored on a non-public route. Absent => the shared bucket, unchanged for every route
   * defined before this field existed.
   *
   * `scope` says whose budget it is. `"tenant"` (the default) is one budget for the whole tenant
   * (`rl:<tenant>:<bucket>`). That is only right where spending it before authentication is harmless: a route that
   * authenticates INSIDE its handler (collect verifies an HMAC) must not let an unauthenticated caller who knows the
   * public tenant id spend the whole shop's budget, so it asks for `"peer"` — one budget per (tenant, connecting
   * address) (`rl:<tenant>:<bucket>:peer:<ip>`), a pre-authentication abuse brake — and counts the shop-wide budget
   * itself after authentication.
   *
   * `"handler"` counts NOTHING in the transport (no pre-handler consume, no shared public bucket): the route's own
   * handler owns all accounting for this bucket. It exists for a route that must authenticate first and may only
   * count refused callers — behind a shared proxy the connecting address is common to the attacker and the real
   * caller, so any pre-authentication count under that address would let the attacker refuse the real caller. The
   * handler reads the connecting address from `context.ip` (never a forwarded header: the transport does not trust
   * any).
   */
  readonly rateLimit?: {
    /** Bucket name, unique per limit class (e.g. `tracking-collect`); never contains the tenant or the caller. */
    readonly bucket: string;
    /** Requests allowed per window: per tenant, or per connecting address when `scope` is `"peer"`. Advisory for `"handler"`. */
    readonly limit: number;
    /** Whose budget; absent => `"tenant"`. */
    readonly scope?: "tenant" | "peer" | "handler";
  };
  /**
   * T10.6: opt-in for a route a SUSPENDED tenant must still be able to call (paying an overdue
   * invoice). Absent ⇒ refused while suspended, unless it is an authenticated `GET` — see
   * `suspendedTenantMayCall`. A cancelled tenant is refused regardless.
   */
  readonly allowWhenSuspended?: boolean;
  /**
   * Plan 2C-3: a route that takes a raw binary body (an image upload) instead of JSON. The bytes
   * arrive as `context.rawBody` and the type as `context.headers["content-type"]`. The listed content
   * types are accepted ON THIS ROUTE ONLY, and the transport refuses anything over `maxBytes` with
   * 413 (before reading it) and any other content type with 415. Authentication, tenant resolution
   * and the permission guard run exactly as for every other route.
   */
  readonly binaryBody?: {
    readonly maxBytes: number;
    readonly contentTypes: readonly string[];
  };
  readonly summary: string;
  readonly schema: {
    readonly body?: z.ZodType<TBody>;
    readonly params?: z.ZodType<TParams>;
    readonly querystring?: z.ZodType<TQuery>;
  };
  handle(input: {
    readonly body: TBody;
    readonly params: TParams;
    readonly query: TQuery;
    readonly context: RequestContext;
  }): Promise<TransportResponse>;
}

/** Identity helper that preserves inference for route authors. */
export function defineRoute<TBody, TParams, TQuery>(
  route: RouteDefinition<TBody, TParams, TQuery>,
): RouteDefinition<TBody, TParams, TQuery> {
  return route;
}
