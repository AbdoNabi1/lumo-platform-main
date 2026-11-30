import { MIN_SECRET_BYTES } from "./storefront-env";

/**
 * Mis-set optional tracking variables, as one-line warnings for the boot log (`instrumentation.ts`). Nothing here ever
 * refuses to start the storefront: a bad `TRACKING_EDGE_SECRET` already means "capture off" (`trackingEdgeSecret`) and a
 * bad `STOREFRONT_TRUSTED_PROXIES` already means "the Railway default" (`trustedProxyCount`); this only makes that
 * visible, once, instead of silent. A warning names the variable and the rule, never the value.
 *
 * An unset or blank `STOREFRONT_TRUSTED_PROXIES` is the normal "use the default" and is not reported.
 */
type Env = Readonly<Record<string, string | undefined>>;

const MAX_TRUSTED_PROXIES = 8;

export function trackingEnvWarnings(env: Env = process.env): string[] {
  const warnings: string[] = [];

  // Literal keys: scripts/ops/check-env-docs.mjs finds env reads by their quoted name.
  const secret = env["TRACKING_EDGE_SECRET"];
  if (secret !== undefined && new TextEncoder().encode(secret).length < MIN_SECRET_BYTES) {
    warnings.push(
      `storefront: TRACKING_EDGE_SECRET ignored: it must be at least ${MIN_SECRET_BYTES} characters ` +
        `(it is ${secret === "" ? "empty" : "shorter"}); tracking capture stays off until a valid value is set`,
    );
  }

  const proxies = env["STOREFRONT_TRUSTED_PROXIES"]?.trim();
  if (proxies !== undefined && proxies !== "") {
    if (!/^\d{1,2}$/u.test(proxies)) {
      warnings.push(
        "storefront: STOREFRONT_TRUSTED_PROXIES ignored: it must be a whole number from 0 to " +
          `${MAX_TRUSTED_PROXIES}; using the default of 1 (Railway's edge)`,
      );
    } else if (Number(proxies) > MAX_TRUSTED_PROXIES) {
      warnings.push(
        `storefront: STOREFRONT_TRUSTED_PROXIES is capped: it can be at most ${MAX_TRUSTED_PROXIES}; using ${MAX_TRUSTED_PROXIES}`,
      );
    }
  }
  return warnings;
}
