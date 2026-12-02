import { isValidElement, Suspense, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ProductsToolbar } from "@/components/products/products-toolbar";
import { productBulkPermissionsFor } from "@/lib/products/bulk-status";
import { productsSuspenseKey } from "@/lib/products/products-list-params";
import { en } from "@/messages/en";

const mocks = vi.hoisted(() => ({
  readSession: vi.fn(),
  fetchProductsPage: vi.fn(),
  fetchBrandsPage: vi.fn(),
  search: "",
}));

vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    (["admin", "operator", "viewer"] as const).find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/lib/api/products", () => ({ fetchProductsPage: mocks.fetchProductsPage }));
vi.mock("@/lib/api/brands", () => ({ fetchBrandsPage: mocks.fetchBrandsPage }));
vi.mock("@/components/app-shell", () => ({ AppShell: () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/app/products/actions", () => ({ runBulkProductStatusAction: vi.fn() }));

const { default: ProductsPage } = await import("./page");
const { ProductsResults } = await import("./products-results");

beforeEach(() => {
  expect.hasAssertions();
  mocks.readSession.mockReset().mockResolvedValue({ roles: ["admin"] });
  mocks.fetchProductsPage.mockReset();
  mocks.fetchBrandsPage.mockReset().mockResolvedValue({
    outcome: "ok",
    items: [{ id: "b1", name: "Nile Cotton", slug: "nile-cotton" }],
    pageInfo: { hasNextPage: false, endCursor: null },
  });
  mocks.search = "";
});
afterEach(cleanup);

type Found = ReactElement<{ children?: ReactNode }>;

function findAll(node: ReactNode, match: (element: Found) => boolean): Found[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, match));
  if (!isValidElement(node)) return [];
  const element = node as Found;
  return [...(match(element) ? [element] : []), ...findAll(element.props.children, match)];
}

const row = (id: string, name: string, status = "published") => ({
  id,
  sku: `S-${id}`,
  name,
  slug: id,
  status,
  variantCount: 1,
  priceAmountMinor: 1000,
  currency: "EGP",
  brandId: null,
  productType: null,
  tags: [],
  trackedVariantCount: 1,
  stockAvailable: 5,
});

const okPage = (items = [row("p1", "Plush Bear")], over: Record<string, unknown> = {}) => ({
  outcome: "ok",
  items,
  pageInfo: { hasNextPage: false, endCursor: null },
  ...over,
});

async function resultsFor(params: Record<string, string>, role = "admin") {
  const element = await ProductsResults({
    params,
    t: en,
    locale: "en",
    permissions: productBulkPermissionsFor(role),
  });
  return render(<>{element}</>);
}

describe("Products page", () => {
  it("status/vendor/type/tag/sort → API status/brandId/productType/tag/sort", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage());

    await resultsFor({
      q: " tee ",
      status: "draft",
      vendor: "b1",
      type: "Shirts",
      tag: "summer",
      sort: "created_asc",
      after: "p9",
    });

    expect(mocks.fetchProductsPage).toHaveBeenCalledWith({
      first: 20,
      query: "tee",
      status: "draft",
      brandId: "b1",
      productType: "Shirts",
      tag: "summer",
      sort: "created_asc",
      after: "p9",
    });
  });

  it("default sort sent explicitly created_desc", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage());
    await resultsFor({});
    expect(mocks.fetchProductsPage).toHaveBeenCalledWith({ first: 20, sort: "created_desc" });
  });

  it("the All tab shows archived (no status param)", async () => {
    mocks.fetchProductsPage.mockResolvedValue(
      okPage([row("p1", "Plush Bear"), row("p2", "Old Mug", "archived")]),
    );

    await resultsFor({});

    expect(mocks.fetchProductsPage.mock.calls[0]?.[0]).not.toHaveProperty("status");
    expect(screen.getByText("Old Mug")).toBeInTheDocument();
    expect(screen.getByText("Archived")).toBeInTheDocument();
  });

  it("Suspense key includes all filter params", async () => {
    const keysFor = async (params: Record<string, string>) => {
      const tree = await ProductsPage({ searchParams: Promise.resolve(params) });
      const suspense = findAll(tree, (element) => element.type === Suspense)[0];
      expect(suspense, "a Suspense boundary").toBeDefined();
      return suspense?.key;
    };
    const base = await keysFor({});
    const variants: Record<string, string>[] = [
      { q: "a" },
      { status: "draft" },
      { vendor: "b1" },
      { type: "t" },
      { tag: "g" },
      { sort: "created_asc" },
      { after: "p2" },
      { stack: "p1" },
    ];
    const keys = await Promise.all(variants.map((params) => keysFor(params)));
    expect(new Set([base, ...keys]).size).toBe(9);
    expect(await keysFor({ status: "draft", tag: "g" })).toBe(
      productsSuspenseKey({ status: "draft", tag: "g" }),
    );
  });

  it("the toolbar and tabs sit outside Suspense; vendors come from the brands list", async () => {
    const tree = await ProductsPage({ searchParams: Promise.resolve({}) });
    const suspense = findAll(tree, (element) => element.type === Suspense)[0];
    const insideSuspense = findAll(suspense?.props.children as ReactNode, () => true);
    expect(insideSuspense.some((element) => element.type === ProductsToolbar)).toBe(false);

    const toolbar = findAll(tree, (element) => element.type === ProductsToolbar)[0];
    expect(toolbar?.props).toMatchObject({ vendors: [{ id: "b1", name: "Nile Cotton" }] });
  });

  it("an unreadable brands list leaves the vendor filter empty instead of failing the page", async () => {
    mocks.fetchBrandsPage.mockResolvedValue({ outcome: "error", message: "boom" });
    const tree = await ProductsPage({ searchParams: Promise.resolve({}) });
    const toolbar = findAll(tree, (element) => element.type === ProductsToolbar)[0];
    expect(toolbar?.props).toMatchObject({ vendors: [] });
  });

  it("empty-filtered copy when a filter matches nothing", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage([]));
    await resultsFor({ status: "archived" });
    expect(screen.getByRole("note")).toHaveTextContent("No products match these filters.");
  });

  it("an empty library on page 1 without filters says so", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage([]));
    await resultsFor({});
    expect(screen.getByRole("note")).toHaveTextContent("No products yet.");
  });

  it("an empty later page keeps pagination so it can be left", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage([]));
    mocks.search = "after=p9&stack=";
    await resultsFor({ after: "p9", stack: "" });
    expect(screen.getByRole("note")).toHaveTextContent("There are no more products on this page.");
    expect(screen.getByRole("button", { name: "Previous" })).toBeEnabled();
    expect(screen.queryByText("No products yet.")).toBeNull();
  });

  it("a read failure renders the error state, an unauthorized read the sign-in state", async () => {
    mocks.fetchProductsPage.mockResolvedValue({ outcome: "error", message: "boom" });
    const { unmount } = await resultsFor({});
    expect(screen.getByRole("note")).toHaveTextContent("Couldn't load products");
    unmount();

    mocks.fetchProductsPage.mockResolvedValue({ outcome: "unauthorized" });
    await resultsFor({});
    expect(screen.getByRole("note")).toHaveTextContent("Sign in to view products.");
  });

  it("admin and operator get checkboxes; viewer and unknown roles get none and no bar (document.body)", async () => {
    mocks.fetchProductsPage.mockResolvedValue(okPage());
    const first = await resultsFor({}, "operator");
    expect(screen.getAllByRole("checkbox").length).toBe(2);
    first.unmount();

    for (const role of ["viewer", "stranger"]) {
      mocks.search = "";
      const view = await resultsFor({}, role);
      expect(document.body.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
      expect(document.body.querySelector('[role="toolbar"]')).toBeNull();
      expect(document.body.textContent).not.toMatch(/Set as active|Set as draft|Archive/);
      expect(screen.getByText("Plush Bear")).toBeInTheDocument();
      view.unmount();
    }
  });
});
