import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * Wave 3b-1b-3 — the returns components run in the browser: a value import from `lib/api/*` (the server-only client)
 * breaks `next build`, which neither vitest nor tsc notices.
 */
const DIR = join(process.cwd(), "src", "components", "orders", "returns");
const files = readdirSync(DIR).filter(
  (name) => /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name),
);

/** An import or re-export that reaches `lib/api/` and is not erased. */
const VALUE_API =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\sfrom\s+)?["'](?:@\/lib\/api\/|(?:\.\.\/)+lib\/api\/)/m;
const SERVER_ONLY = /from\s+["'](?:next\/headers|server-only|@\/lib\/auth\/session)["']/;

beforeEach(() => {
  expect.hasAssertions();
});

describe("client boundary: components/orders/returns", () => {
  it("finds the owners and their hook", () => {
    expect(files).toContain("use-return-operation.ts");
    expect(files).toContain("create-return-form.tsx");
    expect(files).toContain("returns-board.tsx");
  });

  it("recognises the shapes it must refuse", () => {
    expect(VALUE_API.test('import { x } from "@/lib/api/returns";')).toBe(true);
    expect(VALUE_API.test('import type { X } from "@/lib/api/returns";')).toBe(false);
  });

  it.each(files)("%s takes no value from the server", (name) => {
    const source = readFileSync(join(DIR, name), "utf8");
    expect(source).not.toMatch(VALUE_API);
    expect(source).not.toMatch(SERVER_ONLY);
    expect(source.split("\n").length).toBeLessThan(420);
  });
});
