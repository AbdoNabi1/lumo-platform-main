import { assertStorefrontProductionEnv, missingStorefrontEnv } from "./lib/storefront-env";
import { trackingEnvWarnings } from "./lib/tracking-env-warnings";

/**
 * Next calls this once per server start. A production storefront without its secrets does not boot.
 *
 * Some deployments run a production build with APP_ENV=local (see infrastructure/railway/README.md),
 * where the assertion above is silent by design. There the missing names are logged instead, so the
 * gap shows up in the deploy logs (names only, never values).
 */
export function register(): void {
  if (process.env["NEXT_RUNTIME"] !== "nodejs") return;
  // Optional tracking variables never stop the storefront starting: a bad one is off/default, and said so once here.
  for (const warning of trackingEnvWarnings()) console.warn(warning);
  assertStorefrontProductionEnv();
  if (process.env["NODE_ENV"] !== "production") return;
  const missing = missingStorefrontEnv();
  if (missing.length > 0) {
    console.error(
      `storefront: production build with a development-like APP_ENV is missing: ${missing.join(", ")}; the unlock cookie, revalidation and preview framing stay off until they are set`,
    );
  }
}
