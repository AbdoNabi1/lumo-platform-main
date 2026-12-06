import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

beforeEach(() => {
  expect.hasAssertions();
});

const SRC = path.resolve(__dirname, "../..");
const DIRECTORIES = ["components/inventory", "app/inventory"].map((dir) => path.join(SRC, dir));

/** Every non-test component/page/action source of the Inventory surface. */
function sources(): { readonly name: string; readonly text: string }[] {
  return DIRECTORIES.flatMap((dir) =>
    readdirSync(dir)
      .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file))
      .map((file) => ({
        name: `${path.basename(dir)}/${file}`,
        text: readFileSync(path.join(dir, file), "utf8"),
      })),
  );
}

// Physical-direction utilities break RTL: margins/paddings with an explicit side, text alignment and offsets.
const PHYSICAL =
  /(?<![\w-])(?:-?(?:ml|mr|pl|pr)-[\w[./]+|text-(?:left|right)|-?(?:left|right)-[\w[./]+|rounded-(?:l|r|tl|tr|bl|br)(?:-[\w[./]+)?(?![\w-])|border-(?:l|r)(?![\w])|float-(?:left|right))/g;

describe("Inventory components use logical CSS only", () => {
  it("no ml-/mr-/pl-/pr-/text-left/text-right/left-/right- in the inventory components", () => {
    const found = sources().flatMap(({ name, text }) =>
      [...text.matchAll(PHYSICAL)].map((match) => `${name}: ${match[0]}`),
    );
    expect(found).toEqual([]);
  });

  it("scans the new stock table files", () => {
    const names = sources().map((source) => source.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "inventory/stock-levels-table.tsx",
        "inventory/stock-levels-toolbar.tsx",
        "inventory/stock-levels-pagination.tsx",
        "inventory/stock-cell.tsx",
        "inventory/unassigned-stock-row.tsx",
        "inventory/inventory-results.tsx",
        "inventory/stock-adjust-popover.tsx",
        "inventory/pending-bar.tsx",
        "inventory/adjustment-history-drawer.tsx",
        "inventory/stock-draft-context.tsx",
        "inventory/history-button.tsx",
        "inventory/layout.tsx",
      ]),
    );
  });

  it("the pattern really catches the physical utilities it is meant to", () => {
    for (const bad of [
      "ml-2",
      "mr-auto",
      "pl-4",
      "pr-[3px]",
      "text-left",
      "text-right",
      "left-0",
      "right-2",
      "-ml-1",
      "rounded-l-lg",
      "rounded-tr",
    ]) {
      expect(`class="${bad}"`.match(PHYSICAL)).not.toBeNull();
    }
    for (const good of [
      "ms-2",
      "me-auto",
      "ps-4",
      "pe-3",
      "text-start",
      "text-end",
      "start-0",
      "end-2",
      "inset-s-0",
      "rounded-lg",
      "rounded-2xl",
      "rounded-full",
    ]) {
      expect(`class="${good}"`.match(PHYSICAL)).toBeNull();
    }
  });
});
