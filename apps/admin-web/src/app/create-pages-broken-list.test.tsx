import { cloneElement, isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";

/**
 * Categories and Brands with the real API client: a list that answers 200 and cannot be used must
 * not take the page down, because the draft of a record that may be stored lives on it.
 */
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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

const men = { id: "parent-1", name: "رجالي", slug: "men", parentId: null };
const GOOD = JSON.stringify({ items: [men], pageInfo: { hasNextPage: false, endCursor: null } });
let list = GOOD;
let sent: Record<string, unknown>[] = [];

beforeEach(() => {
  expect.hasAssertions();
  list = GOOD;
  sent = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method !== "POST") return new Response(list, { status: 200 });
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    sent.push(body);
    // The first save is stored and its answer lost; the same handle is taken from then on.
    if (sent.length === 1) throw new TypeError("fetch failed");
    return sent[0]?.["slug"] === body["slug"]
      ? new Response(
          JSON.stringify({ code: "CONFLICT", message: "A record with this slug already exists" }),
          { status: 409 },
        )
      : new Response("{}", { status: 201 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const screens = [
  ["categories", CategoriesPage, en.categoryCreateForm, en.categoriesPage.error],
  ["brands", BrandsPage, en.brandCreateForm, en.brandsPage.error],
] as const;
const broken = [
  ["cut in the middle", GOOD.slice(0, 40)],
  ["without its pageInfo", JSON.stringify({ items: [men] })],
  ["with an item of null", GOOD.replace(JSON.stringify(men), "null")],
] as const;

describe.each(screens)("the %s page", (kind, page, copy, listError) => {
  it.each(broken)("keeps the draft when the list comes %s", async (_what, body) => {
    const read = async () => serverTree(await page({ searchParams: Promise.resolve({}) }));
    const view = render(await read());
    const refresh = async () => {
      const tree = await read();
      await act(async () => view.rerender(tree));
    };
    const press = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.submit }));
      });
    const type = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    type(copy.name, "أحذية");
    type(copy.slug, "my-handle");
    if (kind === "categories") type(en.categoryCreateForm.parentId, men.id);

    await press();
    expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
    list = body;
    await press();
    await refresh();
    expect(screen.getByText(listError)).toBeVisible();
    expect(screen.getByText(en.formErrors.handleTaken)).toBeVisible();
    expect(screen.getByLabelText(copy.name)).toHaveValue("أحذية");
    expect(screen.getByLabelText(copy.slug)).toHaveValue("my-handle");

    list = GOOD;
    await refresh();
    await press();
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ name: "أحذية", slug: "my-handle" });
    if (kind === "categories") expect(sent[0]).toMatchObject({ parentId: men.id });
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
  });
});
