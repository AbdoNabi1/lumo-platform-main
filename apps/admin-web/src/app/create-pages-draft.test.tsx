import { cloneElement, isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { suggestHandle } from "@/lib/suggest-handle";
import { en } from "@/messages/en";

/**
 * The Categories and Brands pages with their real actions: a create form's draft lives until the
 * server confirms the record, also when the list behind it cannot be read.
 */
const api = vi.hoisted(() => ({
  fetchCategoriesPage: vi.fn(),
  createCategory: vi.fn(),
  fetchBrandsPage: vi.fn(),
  createBrand: vi.fn(),
}));
vi.mock("@/lib/api/categories", () => ({ ...api, deleteCategory: vi.fn(), moveCategory: vi.fn() }));
vi.mock("@/lib/api/brands", () => ({ ...api, deleteBrand: vi.fn(), updateBrand: vi.fn() }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const { default: CategoriesPage } = await import("./categories/page");
const { default: BrandsPage } = await import("./brands/page");

/** The page's tree with its async parts run, as the server sends it. */
async function serverTree(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(serverTree));
  if (!isValidElement<{ children?: ReactNode }>(node)) return node;
  const type: unknown = node.type;
  if (typeof type === "function" && type.constructor.name === "AsyncFunction") {
    return serverTree(await (type as (props: unknown) => Promise<ReactNode>)(node.props));
  }
  const { children } = node.props;
  if (children === undefined) return node;
  const next = await serverTree(children);
  return Array.isArray(children)
    ? cloneElement(node, undefined, ...(next as ReactNode[]))
    : cloneElement(node, undefined, next);
}

/** The page on screen; `refresh` reads it again and keeps what React keeps. */
async function open(page: typeof CategoriesPage) {
  const read = async () => serverTree(await page({ searchParams: Promise.resolve({}) }));
  const view = render(await read());
  return async () => {
    const tree = await read();
    await act(async () => {
      view.rerender(tree);
    });
  };
}

const NAME = "أحذية";
const men = { id: "parent-1", name: "رجالي", slug: "men", parentId: null };
const women = { id: "parent-2", name: "حريمي", slug: "women", parentId: null };
const lost = { outcome: "error", message: "fetch failed" };
const taken = {
  outcome: "conflict",
  message: "A category with this slug already exists",
  retryable: false,
};

/** What the list answers, and what the server has stored: the first POST's answer is lost. */
let list: { outcome: "ok" | "error" | "unauthorized"; items: unknown[] };
let rows: { slug: string }[];
const page = () =>
  list.outcome === "ok"
    ? { outcome: "ok", items: list.items, pageInfo: { hasNextPage: false, endCursor: null } }
    : { outcome: list.outcome, message: "down" };
const store = async (input: { slug: string }) => {
  if (rows.some((row) => row.slug === input.slug)) return taken;
  rows.push(input);
  return lost;
};

beforeEach(() => {
  expect.hasAssertions();
  list = { outcome: "ok", items: [men, women] };
  rows = [];
  revalidatePath.mockReset();
  for (const fn of Object.values(api)) fn.mockReset();
  api.fetchCategoriesPage.mockImplementation(async () => page());
  api.fetchBrandsPage.mockImplementation(async () => page());
  api.createCategory.mockImplementation(store);
  api.createBrand.mockImplementation(store);
});

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (button: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: button }));
  });
const box = (label: string) => screen.getByLabelText(label);

describe("the categories page", () => {
  const copy = en.categoryCreateForm;
  const parent = () => box(copy.parentId) as HTMLSelectElement;
  const options = () => Array.from(parent().options, (option) => option.textContent);
  const chosen = () => parent().selectedOptions[0]?.textContent;
  const sent = (n: number) => api.createCategory.mock.calls[n]?.[0] as Record<string, unknown>;
  const fill = () => {
    type(copy.name, NAME);
    type(copy.slug, "my-handle");
    type(copy.parentId, men.id);
  };
  const draftIsThere = () => {
    expect(box(copy.name)).toHaveValue(NAME);
    expect(box(copy.slug)).toHaveValue("my-handle");
    expect(parent()).toHaveValue(men.id);
    expect(chosen()).toBe(men.name);
  };

  it.each(["error", "unauthorized"] as const)(
    "keeps the draft after a lost answer and a list that answers %s; the retry is the same",
    async (failed) => {
      const refresh = await open(CategoriesPage);
      fill();
      await press(copy.submit);
      expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
      expect(revalidatePath).not.toHaveBeenCalled();

      list.outcome = failed;
      await refresh();
      expect(screen.getByRole("note")).toHaveTextContent(en.categoriesPage[failed]);
      draftIsThere();
      // The parents of the last list that was read.
      expect(options()).toEqual([copy.parentIdNone, men.name, women.name]);

      list.outcome = "ok";
      await refresh();
      await press(copy.submit);
      expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
      expect(sent(1)).toEqual({ name: NAME, slug: "my-handle", parentId: men.id });
      expect(sent(1)).toEqual(sent(0));
      expect(rows).toHaveLength(1);
    },
  );

  it("keeps the draft when the list cannot be read after a taken handle", async () => {
    rows.push({ slug: "my-handle" });
    const refresh = await open(CategoriesPage);
    fill();
    await press(copy.submit);
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    expect(revalidatePath).toHaveBeenCalledWith("/categories");
    list.outcome = "error";
    await refresh();
    draftIsThere();
    expect(screen.getByText(en.formErrors.handleTaken)).toBeVisible();
  });

  it.each([
    ["holds others", [women]],
    ["is empty", []],
  ])("keeps a chosen parent when a fresh list %s", async (_what, fresh) => {
    const refresh = await open(CategoriesPage);
    type(copy.name, NAME);
    type(copy.parentId, men.id);
    await press(copy.submit);
    list.items = fresh;
    await refresh();
    expect(chosen()).toBe(men.name);
    await press(copy.submit);
    const slug = suggestHandle("category", NAME, { scope: men.id });
    expect(sent(1)).toEqual({ name: NAME, slug, parentId: men.id });
    expect(rows).toHaveLength(1);
  });

  it("offers each parent once, and none that was chosen before and left", async () => {
    const refresh = await open(CategoriesPage);
    type(copy.parentId, men.id);
    expect(options()).toEqual([copy.parentIdNone, men.name, women.name]);
    type(copy.parentId, "");
    list.items = [women];
    await refresh();
    expect(options()).toEqual([copy.parentIdNone, women.name]);
  });

  it.each(["error", "unauthorized"] as const)(
    "offers no form while no list was ever read (%s), and offers it once one is",
    async (failed) => {
      list.outcome = failed;
      const refresh = await open(CategoriesPage);
      expect(screen.getByRole("note")).toHaveTextContent(en.categoriesPage[failed]);
      expect(screen.queryByRole("button", { name: copy.submit })).toBeNull();
      list.outcome = "ok";
      await refresh();
      expect(options()).toEqual([copy.parentIdNone, men.name, women.name]);
    },
  );
});

describe("the brands page", () => {
  const copy = en.brandCreateForm;
  const sent = (n: number) => api.createBrand.mock.calls[n]?.[0] as Record<string, unknown>;

  it("keeps the draft through a lost answer and failed reads; the retry is the same", async () => {
    list.items = [];
    const refresh = await open(BrandsPage);
    type(copy.name, NAME);
    type(copy.slug, "my-handle");
    await press(copy.submit);
    expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
    expect(revalidatePath).not.toHaveBeenCalled();

    list.outcome = "error";
    await refresh();
    expect(screen.getByRole("note")).toHaveTextContent(en.brandsPage.error);
    expect(box(copy.name)).toHaveValue(NAME);
    expect(box(copy.slug)).toHaveValue("my-handle");

    list.outcome = "ok";
    await refresh();
    await press(copy.submit);
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    expect(sent(1)).toEqual({ name: NAME, slug: "my-handle" });
    expect(sent(1)).toEqual(sent(0));
    expect(rows).toHaveLength(1);
    expect(revalidatePath).toHaveBeenCalledWith("/brands");

    list.outcome = "unauthorized";
    await refresh();
    expect(box(copy.name)).toHaveValue(NAME);
    expect(box(copy.slug)).toHaveValue("my-handle");
  });
});
