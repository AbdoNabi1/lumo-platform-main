import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";

/**
 * Security headers (same six as admin-web, `next.config.ts:55-62`). `script-src`/`style-src` keep
 * `'unsafe-inline'` for the same reason admin-web documents (Next's inline hydration payload has no nonce
 * wiring). Narrower than admin-web: the only form posts to this app itself, the app frames nothing and
 * loads no remote images, so there is no kratos/hydra/media/storefront origin and no `https:` frame source.
 */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join("; ");

const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: CONTENT_SECURITY_POLICY },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "geolocation=(), camera=(), microphone=(), payment=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
];

const config: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  // Trace from the monorepo root so workspace packages are bundled into standalone output.
  outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)),
  // Compile the design-system packages from source — no pre-build step needed.
  transpilePackages: ["@platform/ui", "@platform/design"],
  headers() {
    return Promise.resolve([{ source: "/(.*)", headers: SECURITY_HEADERS }]);
  },
};

export default config;
