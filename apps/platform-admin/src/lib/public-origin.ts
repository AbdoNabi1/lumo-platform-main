/**
 * The origin the BROWSER used to reach the platform admin — the one a redirect must name.
 * Edge-safe (no `node:*` imports): `middleware.ts` runs on the Edge runtime and needs this too.
 *
 * Why `request.nextUrl.origin` is not used: a Next standalone server builds it from the address it
 * bound to, not from the request. Measured against admin-web's build with `PORT=8080
 * HOSTNAME=127.0.0.1` and a correct `Host`/`X-Forwarded-*`: a redirect carried
 * `https://localhost:8080/...`. On Railway that is the container's own name, which the browser
 * cannot reach.
 *
 * Order: `PLATFORM_ADMIN_ORIGIN` when set (an operator-pinned value, nothing taken from the request) →
 * `x-forwarded-host`/`host` + `x-forwarded-proto` → `nextUrl.origin` (only when the request carries
 * no usable host). A host that is not a plain `name[:port]` is ignored rather than trusted;
 * pinning `PLATFORM_ADMIN_ORIGIN` removes the dependency on the request headers altogether.
 */
interface OriginSource {
  readonly headers: Headers;
  readonly nextUrl: { readonly origin: string };
}

const PLAIN_HOST = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

function firstValue(value: string | null): string | undefined {
  const first = value?.split(",")[0]?.trim();
  return first === undefined || first.length === 0 ? undefined : first;
}

export function publicOrigin(request: OriginSource): string {
  const pinned = process.env["PLATFORM_ADMIN_ORIGIN"]?.trim();
  if (pinned !== undefined && pinned.length > 0) return pinned.replace(/\/+$/, "");

  const host =
    firstValue(request.headers.get("x-forwarded-host")) ?? firstValue(request.headers.get("host"));
  if (host === undefined || !PLAIN_HOST.test(host)) return request.nextUrl.origin;

  const forwarded = firstValue(request.headers.get("x-forwarded-proto"))?.toLowerCase();
  const proto =
    forwarded === "http" || forwarded === "https"
      ? forwarded
      : host.startsWith("localhost")
        ? "http"
        : "https";
  return `${proto}://${host}`;
}
