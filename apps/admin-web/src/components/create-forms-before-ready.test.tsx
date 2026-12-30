import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { ReactElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import type { CategoryDto } from "@/lib/api/categories";
import { suggestHandle } from "@/lib/suggest-handle";
import { en } from "@/messages/en";

/** What was typed into the server's page before React was ready must not be lost on its first render. */
vi.mock("@/app/brands/actions", () => ({ createBrandAction: vi.fn() }));
vi.mock("@/app/categories/actions", () => ({ createCategoryAction: vi.fn() }));
vi.mock("@/app/collections/actions", () => ({ createCollectionAction: vi.fn() }));

const { BrandCreateForm } = await import("./brands/brand-create-form");
const { CategoryCreateForm } = await import("./categories/category-create-form");
const { CollectionCreateForm } = await import("./collections/collection-create-form");

const parents = [{ id: "parent-1", name: "رجالي" }] as unknown as readonly CategoryDto[];
const NAME = "أحذية";

beforeEach(() => {
  expect.hasAssertions();
  document.body.innerHTML = "";
});

/** The server's HTML, the boxes filled, then the page made ready. */
async function filledBeforeReady(element: ReactElement, values: Record<string, string>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  container.innerHTML = renderToString(element);
  const box = (name: string) =>
    container.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement;
  expect(box("slug").value).toBe("");
  for (const [name, value] of Object.entries(values)) box(name).value = value;
  await act(async () => {
    hydrateRoot(container, element);
  });
  return box;
}

describe.each([
  ["brand", <BrandCreateForm key="b" t={en} />],
  ["category", <CategoryCreateForm key="c" categories={parents} t={en} />],
  ["collection", <CollectionCreateForm key="k" t={en} />],
] as const)("a %s name typed before the page was ready", (kind, element) => {
  it("stays, and its handle is filled in", async () => {
    const box = await filledBeforeReady(element, { name: NAME });
    expect(box("name").value).toBe(NAME);
    expect(box("slug").value).toBe(suggestHandle(kind, NAME));
  });

  it("stays beside a handle typed then, which is kept as it is", async () => {
    const box = await filledBeforeReady(element, { name: NAME, slug: "mine" });
    await act(async () => {
      fireEvent.change(box("name"), { target: { value: `${NAME} 2` } });
    });
    expect(box("slug").value).toBe("mine");
  });
});

describe("a parent chosen before the page was ready", () => {
  it("is still chosen after the name is typed", async () => {
    const box = await filledBeforeReady(<CategoryCreateForm categories={parents} t={en} />, {
      parentId: "parent-1",
    });
    await act(async () => {
      fireEvent.change(box("name"), { target: { value: NAME } });
    });
    expect(box("parentId").value).toBe("parent-1");
    expect(box("slug").value).toBe(suggestHandle("category", NAME, { scope: "parent-1" }));
  });
});
