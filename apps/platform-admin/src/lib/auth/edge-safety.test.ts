import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, expect, it } from "vitest";
beforeEach(() => expect.hasAssertions());
const root = path.resolve(__dirname, "../..");
function source(file: string): string {
  return readFileSync(path.join(root, file), "utf8");
}
it("keeps edge imports in the allowlist", () => {
  expect(source("lib/auth/claims.ts")).not.toMatch(/\b(?:import|require)\b/);
  const imports = (text: string) =>
    Array.from(
      text.matchAll(/(?:\bfrom\s*|\bimport\s*|\b(?:import|require)\s*\(\s*)["']([^"']+)["']/g),
      (match) => match[1],
    );
  expect(source("lib/auth/config.ts")).not.toMatch(/\b(?:require|import)\s*\(/);
  expect(source("middleware.ts")).not.toMatch(/\b(?:require|import)\s*\(/);
  expect(imports(source("lib/auth/config.ts"))).toEqual(["@/lib/env"]);
  for (const name of imports(source("middleware.ts")))
    expect([
      "jose",
      "next/server",
      "@/lib/auth/claims",
      "@/lib/auth/config",
      "@/lib/auth/session-cookie",
      "@/lib/public-origin",
    ]).toContain(name);
});
it("contains none of the forbidden source literals", () => {
  const forbidden = [
    ["TENANT", "DEFAULT", "ID"].join("_"),
    ["ADMIN", "API", "TOKEN"].join("_"),
    ["HYDRA", ""].join("_"),
    ["KRATOS", ""].join("_"),
    ["merchant", "login"].join("/"),
    ["merchant", "signup"].join("-"),
  ];
  function scan(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(file);
      else if (/\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
        for (const term of forbidden) expect(readFileSync(file, "utf8")).not.toContain(term);
    }
  }
  scan(root);
});
