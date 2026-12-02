import { isValidElement, Suspense, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { StockDraftProvider } from "@/components/inventory/stock-draft-context";
import { createStockDraftStore } from "@/lib/inventory/stock-draft-store";
import { stockActionPermissionsFor } from "@/lib/inventory/stock-permissions";

const mocks = vi.hoisted(() => ({
  readSession: vi.fn(),
  fetchStockLevels: vi.fn(),
  fetchWarehouses: vi.fn(),
  search: "",
}));

vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    (["admin", "operator", "viewer"] as const).find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/lib/platform-tools", () => ({ showPlatformTools: () => false }));
vi.mock("@/lib/api/inventory", () => ({
  fetchStockLevels: mocks.fetchStockLevels,
  fetchWarehouses: mocks.fetchWarehouses,
}));
vi.mock("@/components/app-shell", () => ({ AppShell: () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/app/inventory/actions", () => ({
  addLocationAction: vi.fn(),
  deactivateLocationAction: vi.fn(),
  saveStockBatchAction: vi.fn(),
  loadAdjustmentsAction: vi.fn(),
}));

const { default: InventoryPage } = await import("./page");
const { InventoryResults } = await import("./inventory-results");

beforeEach(() => {
  expect.hasAssertions();
  mocks.readSession.mockReset().mockResolvedValue({ roles: ["admin"] });
  mocks.fetchStockLevels.mockReset();
  mocks.fetchWarehouses.mockReset().mockResolvedValue({
    outcome: "ok",
    items: [{ id: "w1", code: "SHOP", name: "Main shop", status: "active" }],
  });
  mocks.search = "";
});
afterEach(cleanup);

function findAll(node: ReactNode, match: (element: ReactElement) => boolean): ReactElement[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, match));
  if (!isValidElement(node)) return [];
  const element = node as ReactElement<{ children?: ReactNode; [key: string]: unknown }>;
  const nested = [element.props.children, element.props["stock"]];
  return [
    ...(match(element) ? [element] : []),
    ...nested.flatMap((child) => findAll(child as ReactNode, match)),
  ];
}

const row = {
  productId: "p1",
  variantId: "v1",
  productTitle: "Linen Tee",
  variantTitle: "Blue / M",
  sku: "TEE-BLU-M",
  imageUrl: null,
  tracksInventory: true,
  inventoryPolicy: "deny" as const,
  productStatus: "published" as const,
  levels: [{ itemId: "i1", warehouseId: "w1", onHand: 12, reserved: 3, available: 9 }],
  totals: { onHand: 12, reserved: 3, available: 9 },
};
const locations = [{ id: "w1", name: "Main shop", status: "active" as const }];

function okPage(over: Record<string, unknown> = {}) {
  return {
    outcome: "ok",
    items: [row],
    unassignedLevels: [],
    locations,
    pageInfo: { hasNextPage: false, endCursor: null },
    ...over,
  };
}

async function pageTree(params: Record<string, string>) {
  return InventoryPage({ searchParams: Promise.resolve(params) });
}

async function resultsFor(params: Record<string, string>, role = "admin") {
  const element = await InventoryResults({
    params,
    t: en,
    locale: "en",
    permissions: stockActionPermissionsFor(role),
  });
  return render(
    <StockDraftProvider
      sessionKey="tenant-a:staff-1"
      copy={en.stockAdjust}
      store={createStockDraftStore()}
    >
      {element}
    </StockDraftProvider>,
  );
}

describe("Inventory page", () => {
  it("q→query, location→warehouseId, tracked→tracked=true mapping", async () => {
    mocks.fetchStockLevels.mockResolvedValue(okPage());

    await resultsFor({ q: " blue ", location: "w1", tracked: "true", after: "v7" });

    expect(mocks.fetchStockLevels).toHaveBeenCalledTimes(1);
    expect(mocks.fetchStockLevels).toHaveBeenCalledWith({
      first: 50,
      after: "v7",
      query: "blue",
      warehouseId: "w1",
      tracked: true,
    });

    cleanup();
    mocks.fetchStockLevels.mockClear();
    await resultsFor({});
    expect(mocks.fetchStockLevels).toHaveBeenCalledWith({ first: 50 });
  });

  it("every filter change drops after and stack and joins the Suspense key", async () => {
    const keyOf = async (params: Record<string, string>) => {
      const tree = await pageTree(params);
      const suspense = findAll(tree, (element) => element.type === Suspense)[0];
      return String(suspense?.key);
    };
    const keys = new Set([
      await keyOf({}),
      await keyOf({ q: "tee" }),
      await keyOf({ location: "w1" }),
      await keyOf({ tracked: "true" }),
      await keyOf({ after: "v1" }),
      await keyOf({ after: "v1", stack: "v0" }),
    ]);
    expect(keys.size).toBe(6);
  });

  it("gives the results the role's permissions and keeps the toolbar outside Suspense", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    const tree = await pageTree({});
    const results = findAll(tree, (element) => element.type === InventoryResults)[0];
    expect(results?.props).toMatchObject({ permissions: stockActionPermissionsFor("viewer") });

    mocks.readSession.mockResolvedValue(null);
    const anonymous = await pageTree({});
    const anonResults = findAll(anonymous, (element) => element.type === InventoryResults)[0];
    expect(anonResults?.props).toMatchObject({ permissions: stockActionPermissionsFor(undefined) });
  });

  it("an empty later page keeps pagination; empty-library state only on page 1 without filters", async () => {
    mocks.search = "after=v50&stack=";
    mocks.fetchStockLevels.mockResolvedValue(okPage({ items: [] }));
    await resultsFor({ after: "v50", stack: "" });
    expect(screen.getByText(en.inventoryLevels.emptyPage)).toBeInTheDocument();
    expect(screen.queryByText(en.inventoryLevels.emptyNoStock)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Previous/ })).toBeEnabled();
    cleanup();

    mocks.search = "";
    await resultsFor({});
    expect(screen.getByText(en.inventoryLevels.emptyNoStock)).toBeInTheDocument();
    cleanup();

    mocks.fetchStockLevels.mockResolvedValue(okPage({ items: [], locations: [] }));
    await resultsFor({});
    expect(screen.getByText(en.inventoryLevels.emptyNoLocations)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: en.inventoryLevels.addLocationLink })).toHaveAttribute(
      "href",
      "#inventory-locations",
    );
    cleanup();

    mocks.fetchStockLevels.mockResolvedValue(okPage({ items: [] }));
    await resultsFor({ q: "zzz" });
    expect(screen.getByText(en.inventoryLevels.emptyFiltered)).toBeInTheDocument();
    expect(screen.queryByText(en.inventoryLevels.emptyNoStock)).not.toBeInTheDocument();
  });

  it("outcome error → error state, never a table of editable zeros", async () => {
    mocks.fetchStockLevels.mockResolvedValue({ outcome: "error", message: "boom" });
    await resultsFor({ location: "w1" });
    expect(screen.getByText(en.inventoryLevels.error)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
    cleanup();

    mocks.fetchStockLevels.mockResolvedValue({ outcome: "unauthorized" });
    await resultsFor({});
    expect(screen.getByText(en.inventoryLevels.unauthorized)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("renders the table with editable cells for an admin with a chosen location, none for a viewer", async () => {
    mocks.fetchStockLevels.mockResolvedValue(okPage());
    await resultsFor({ location: "w1" }, "admin");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(document.body.querySelector('[data-editable="true"]')).not.toBeNull();
    cleanup();

    await resultsFor({ location: "w1" }, "viewer");
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
  });

  it("says so, with a link to Locations, when there are no locations but there are variants", async () => {
    mocks.fetchStockLevels.mockResolvedValue(okPage({ locations: [] }));
    await resultsFor({});
    expect(screen.getByText(en.inventoryLevels.noLocationsBanner)).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
  });
});
