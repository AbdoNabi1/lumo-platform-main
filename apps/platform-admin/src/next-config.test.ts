// @vitest-environment node
import type { NextConfig } from "next";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/**
 * The platform admin's Next config: standalone output, the design-system packages compiled from
 * source, and one narrow Content-Security-Policy (no auth-provider, media or storefront origin; the
 * app frames nothing and is never framed).
 */

// Loaded through a computed path on purpose: a static import would pull `next.config.ts` into the
// lint/type project, which only knows it as a default-project file.
const CONFIG_PATH = ["..", "next.config"].join("/");

async function loadConfig(): Promise<NextConfig> {
  vi.resetModules();
  const loaded = (await import(/* @vite-ignore */ CONFIG_PATH)) as { default: NextConfig };
  return loaded.default;
}

async function headerRules(): Promise<{ key: string; value: string }[]> {
  const config = await loadConfig();
  const rules = await config.headers!();
  return rules[0]!.headers;
}

async function directives(): Promise<string[]> {
  const csp = (await headerRules()).find((h) => h.key === "Content-Security-Policy")!.value;
  return csp.split("; ");
}

describe("platform-admin next.config", () => {
  it("builds a standalone server and compiles the design-system packages from source", async () => {
    expect.hasAssertions();
    const config = await loadConfig();
    expect(config.output).toBe("standalone");
    expect(config.transpilePackages).toEqual(["@platform/ui", "@platform/design"]);
    expect(config.experimental).toBeUndefined();
  });

  it("applies the security headers to every path, exactly as one rule", async () => {
    expect.hasAssertions();
    const config = await loadConfig();
    const rules = await config.headers!();
    expect(rules).toHaveLength(1);
    expect(rules[0]!.source).toBe("/(.*)");
    expect(rules[0]!.headers.map((h) => h.key)).toEqual([
      "Content-Security-Policy",
      "X-Content-Type-Options",
      "X-Frame-Options",
      "Referrer-Policy",
      "Permissions-Policy",
      "Strict-Transport-Security",
    ]);
    expect(rules[0]!.headers.slice(1)).toEqual([
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "geolocation=(), camera=(), microphone=(), payment=()" },
      { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
    ]);
  });

  it("has exactly the ten CSP directives, framing nothing and never framed", async () => {
    expect.hasAssertions();
    const parts = await directives();
    expect(parts).toEqual([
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
    ]);
    expect(parts).toContain("form-action 'self'");
    expect(parts).toContain("frame-src 'none'");
    expect(parts).toContain("frame-ancestors 'none'");
  });

  it("names no auth-provider origin and allows no wildcard scheme", async () => {
    expect.hasAssertions();
    const csp = (await headerRules()).find((h) => h.key === "Content-Security-Policy")!.value;
    expect(csp).not.toContain("kratos");
    expect(csp).not.toContain("hydra");
    expect(csp).not.toContain("https:");
  });

  it("answers the headers through a promise (no async function without await)", async () => {
    expect.hasAssertions();
    const config = await loadConfig();
    expect(config.headers!()).toBeInstanceOf(Promise);
  });

  it("declares headers() without the async modifier (a plain method returning Promise.resolve)", () => {
    expect.hasAssertions();
    const source = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    expect(source).toMatch(/\bheaders\s*\(\s*\)\s*\{\s*return\s+Promise\.resolve\(/);
    expect(source).not.toMatch(/\basync\s+headers\b/);
    expect(source).not.toMatch(/\bheaders\s*:\s*async\b/);
  });
});
