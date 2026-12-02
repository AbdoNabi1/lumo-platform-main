import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

beforeEach(() => {
  expect.hasAssertions();
});

const SRC = path.resolve(__dirname, "../..");

/** The Products list surface added by Wave 3a-2 T7 (the older editor files predate this guard). */
const FILES = [
  "components/products/products-status-tabs.tsx",
  "components/products/products-toolbar.tsx",
  "components/products/products-table.tsx",
  "components/products/products-selection.tsx",
  "components/products/products-bulk-bar.tsx",
  "app/products/page.tsx",
  "app/products/products-results.tsx",
];

// Physical-direction utilities break RTL: margins/paddings with an explicit side, text alignment and offsets.
const PHYSICAL =
  /(?<![\w-])(?:-?(?:ml|mr|pl|pr)-[\w[./]+|text-(?:left|right)|-?(?:left|right)-[\w[./]+|rounded-(?:l|r|tl|tr|bl|br)(?:-[\w[./]+)?(?![\w-])|border-(?:l|r)(?![\w])|float-(?:left|right))/g;

describe("Products list components use logical CSS only", () => {
  it("no ml-/mr-/pl-/pr-/text-left/text-right/left-/right- in the new products components", () => {
    const found = FILES.flatMap((file) =>
      [...readFileSync(path.join(SRC, file), "utf8").matchAll(PHYSICAL)].map(
        (match) => `${file}: ${match[0]}`,
      ),
    );
    expect(found).toEqual([]);
  });

  it("scans every new file (a rename cannot silently skip one)", () => {
    for (const file of FILES) {
      expect(readFileSync(path.join(SRC, file), "utf8").length, file).toBeGreaterThan(0);
    }
  });

  it("the guard itself flags a physical utility and passes a logical one", () => {
    expect("ml-2 text-left pr-3".match(PHYSICAL)).toEqual(["ml-2", "text-left", "pr-3"]);
    expect("ms-2 text-start pe-3 start-3 text-end".match(PHYSICAL)).toBeNull();
  });
});
