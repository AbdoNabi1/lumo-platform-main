import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

beforeEach(() => {
  expect.hasAssertions();
});

const SRC = path.resolve(__dirname, "../..");
const COMPONENTS = path.join(SRC, "components/inventory");

/** Mirrors `lib/client-boundary.test.ts`: a value import of a `lib/api/` module (anything but `import type`). */
const VALUE_API_IMPORT =
  /^\s*(?:import\s+(?!type\b)[^;]*?\sfrom|import|export\s+(?!type\b)[^;]*?\sfrom)\s+["'](?:@\/lib\/api\/|(?:\.\.?\/)+(?:[\w-]+\/)*lib\/api\/)/m;

function isClientFile(source: string): boolean {
  const withoutComments = source.replace(/^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*/, "");
  return /^\s*["']use client["']/.test(withoutComments);
}

function componentFiles(): { readonly name: string; readonly text: string }[] {
  return readdirSync(COMPONENTS)
    .filter((file) => /\.(ts|tsx)$/.test(file) && !/\.test\.(ts|tsx)$/.test(file))
    .map((file) => ({ name: file, text: readFileSync(path.join(COMPONENTS, file), "utf8") }));
}

/** The Inventory components that run in the browser and so must never take a VALUE from `lib/api/`. */
const EXPECTED_CLIENT_COMPONENTS = [
  "locations-card.tsx",
  "stock-levels-toolbar.tsx",
  "stock-levels-pagination.tsx",
  "use-inventory-navigation.ts",
  "stock-draft-context.tsx",
  "stock-cell.tsx",
  "stock-adjust-popover.tsx",
  "pending-bar.tsx",
  "adjustment-history-drawer.tsx",
  "history-button.tsx",
];

describe("Inventory client components keep lib/api/ type-only", () => {
  it("no new Inventory client component value-imports @/lib/api/ (explicit list + every use-client file under components/inventory)", () => {
    const files = componentFiles();
    const clients = files.filter((file) => isClientFile(file.text));
    expect(clients.map((file) => file.name)).toEqual(
      expect.arrayContaining(EXPECTED_CLIENT_COMPONENTS),
    );
    for (const file of clients) {
      expect(VALUE_API_IMPORT.test(file.text), `${file.name} value-imports lib/api/`).toBe(false);
    }
  });

  it("client-boundary guard still sees them as Client Components", () => {
    const byName = new Map(componentFiles().map((file) => [file.name, file.text]));
    for (const name of EXPECTED_CLIENT_COMPONENTS) {
      expect(isClientFile(byName.get(name) ?? ""), `${name} starts with "use client"`).toBe(true);
    }
    // the server-rendered table stays a Server Component: it is the one that may be data-only
    expect(isClientFile(byName.get("stock-levels-table.tsx") ?? "")).toBe(false);
    // and the guard's own pattern does flag a value import while allowing a type import
    expect(VALUE_API_IMPORT.test('import { fetchStockLevels } from "@/lib/api/inventory";')).toBe(
      true,
    );
    expect(
      VALUE_API_IMPORT.test('import type { StockLocationDto } from "@/lib/api/inventory";'),
    ).toBe(false);
  });
});
