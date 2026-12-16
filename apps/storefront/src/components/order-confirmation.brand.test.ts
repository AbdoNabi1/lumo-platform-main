import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Brand lock (`docs/ui/BRAND_LOCK.md`) for the thank-you page's own sources: design tokens only (no
 * raw colour literal), logical CSS only (RTL mirrors on its own: no left/right/ml/mr utilities).
 * The storefront has no wider guard for these; this one covers the files this page is built from.
 */
const FILES = ["order-confirmation.tsx", "order-summary.tsx", "order-summary-toggle.tsx"];

describe.each(FILES)("%s", (file) => {
  // comments may say "left-to-right"; only the code is held to the rule
  const source = readFileSync(join(__dirname, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("has no raw colour literals", () => {
    expect.hasAssertions();
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\b(?:rgb|rgba|hsl|hsla|oklch)\(/);
  });

  it("uses no physical-direction utilities", () => {
    expect.hasAssertions();
    expect(source).not.toMatch(
      /["'\s`](?:-?(?:ml|mr|pl|pr)-|(?:left|right)-|text-(?:left|right)\b)/,
    );
  });

  it("uses no arbitrary colour or radius values", () => {
    expect.hasAssertions();
    expect(source).not.toMatch(/(?:bg|text|border)-\[#/);
    expect(source).not.toMatch(/rounded-\[/);
  });
});
