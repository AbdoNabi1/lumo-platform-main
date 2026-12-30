import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { FormState } from "@/lib/api/mutation";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

/** Brands and categories: an Arabic name with the handle left empty, through the real form and action. */
const api = vi.hoisted(() => ({ createBrand: vi.fn(), createCategory: vi.fn() }));
vi.mock("@/lib/api/brands", () => ({ ...api, deleteBrand: vi.fn(), updateBrand: vi.fn() }));
vi.mock("@/lib/api/categories", () => ({ ...api, deleteCategory: vi.fn(), moveCategory: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { BrandCreateForm } = await import("./brands/brand-create-form");
const { CategoryCreateForm } = await import("./categories/category-create-form");
const { createBrandAction } = await import("@/app/brands/actions");

const forms = [
  {
    kind: "brand",
    create: api.createBrand,
    copy: en.brandCreateForm,
    form: () => <BrandCreateForm t={en} />,
  },
  {
    kind: "category",
    create: api.createCategory,
    copy: en.categoryCreateForm,
    form: () => <CategoryCreateForm categories={[]} t={en} />,
  },
] as const;

beforeEach(() => {
  expect.hasAssertions();
  api.createBrand.mockReset();
  api.createCategory.mockReset();
});

describe.each(forms)("creating a $kind with an Arabic name", ({ kind, create, copy, form }) => {
  const submit = async (name: string) => {
    fireEvent.change(screen.getByLabelText(copy.name), { target: { value: name } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
  };
  const sent = (n: number) => create.mock.calls[n] as [{ name: string; slug: string }, string];

  it("needs no handle; a lost answer sent again is the same request, the next one a new request", async () => {
    create.mockResolvedValueOnce({ outcome: "error", message: "fetch failed" });
    create.mockResolvedValue({ outcome: "ok", data: { id: "1" } });
    render(form());

    await submit("أحذية");
    expect(await screen.findByText(en.formErrors.unexpected)).toBeVisible();
    await submit("أحذية");
    expect(await screen.findByRole("status")).toBeVisible();
    expect(sent(0)[0]).toMatchObject({ name: "أحذية" });
    expect(sent(0)[0].slug).toMatch(new RegExp(`^${kind}-[0-9a-f]{6}$`));
    expect(sent(1)).toEqual(sent(0));

    await submit("أحذية");
    expect(create).toHaveBeenCalledTimes(3);
    expect(sent(2)[1]).not.toBe(sent(0)[1]);
    expect(sent(2)[0].slug).not.toBe(sent(0)[0].slug);
  });

  it("says that the handle may stay empty, and still sends a typed one as it is", async () => {
    create.mockResolvedValue({ outcome: "ok", data: { id: "1" } });
    render(form());
    const handle = screen.getByLabelText(copy.slug);
    expect(handle).toHaveAttribute("placeholder", copy.slugHint);
    fireEvent.change(handle, { target: { value: "my-handle" } });
    await submit("أحذية");
    expect(sent(0)[0].slug).toBe("my-handle");
  });
});

describe("the name is still required", () => {
  it.each(["", "   "])("refuses %j before any request", async (name) => {
    const data = new FormData();
    data.set("name", name);
    const state: FormState = await createBrandAction({ status: "idle" }, data);
    expect(state).toMatchObject({ status: "error", fieldErrors: { name: en.formErrors.invalid } });
    expect(api.createBrand).not.toHaveBeenCalled();
  });

  it("has the hint in Arabic too", () => {
    expect(ar.brandCreateForm.slugHint).toBe(ar.categoryCreateForm.slugHint);
    expect(ar.brandCreateForm.slugHint).not.toBe(en.brandCreateForm.slugHint);
  });
});
