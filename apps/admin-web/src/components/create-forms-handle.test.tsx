import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CategoryDto } from "@/lib/api/categories";
import type { FormState } from "@/lib/api/mutation";
import { suggestHandle } from "@/lib/suggest-handle";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

/** Brands, categories and collections: an Arabic name through the real form and the real action. */
const api = vi.hoisted(() => ({
  createBrand: vi.fn(),
  createCategory: vi.fn(),
  createCollection: vi.fn(),
}));
vi.mock("@/lib/api/brands", () => ({ ...api, deleteBrand: vi.fn(), updateBrand: vi.fn() }));
vi.mock("@/lib/api/categories", () => ({ ...api, deleteCategory: vi.fn(), moveCategory: vi.fn() }));
vi.mock("@/lib/api/collections", () => ({ createCollection: api.createCollection }));
vi.mock("@/lib/api/products", () => ({ fetchProductsPage: vi.fn() }));
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));

const { BrandCreateForm } = await import("./brands/brand-create-form");
const { CategoryCreateForm } = await import("./categories/category-create-form");
const { CollectionCreateForm } = await import("./collections/collection-create-form");
const { createBrandAction } = await import("@/app/brands/actions");

const PARENT = "parent-1";
const parents = [{ id: PARENT, name: "رجالي" }] as unknown as readonly CategoryDto[];
const NAME = "أحذية";
const lost = { outcome: "error", message: "fetch failed" };
const taken = {
  outcome: "conflict",
  message: "A record with this slug already exists",
  retryable: false,
};
const forms = [
  {
    kind: "brand",
    path: "/brands",
    create: api.createBrand,
    copy: en.brandCreateForm,
    form: () => <BrandCreateForm t={en} />,
  },
  {
    kind: "category",
    path: "/categories",
    create: api.createCategory,
    copy: en.categoryCreateForm,
    form: () => <CategoryCreateForm categories={parents} t={en} />,
  },
  {
    kind: "collection",
    path: "/collections",
    create: api.createCollection,
    copy: {
      name: en.collections.form.title,
      slug: en.collections.form.handle,
      submit: en.collections.form.save,
    },
    form: () => <CollectionCreateForm t={en} />,
  },
] as const;

beforeEach(() => {
  expect.hasAssertions();
  api.createBrand.mockReset();
  api.createCategory.mockReset();
  api.createCollection.mockReset();
  revalidatePath.mockReset();
});

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe.each(forms)("creating a $kind", ({ kind, path, create, copy, form }) => {
  const press = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
  const sent = (n: number) => create.mock.calls[n] as [Record<string, unknown>, string];

  it("shows the handle of an Arabic name; after a lost answer the same record is asked for again", async () => {
    create.mockResolvedValueOnce(lost).mockResolvedValueOnce(taken);
    render(form());
    type(copy.name, NAME);
    expect(screen.getByLabelText(copy.slug)).toHaveValue(suggestHandle(kind, NAME));

    await press();
    expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
    // Nothing is confirmed: a list read now could fail and take the draft with it.
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(screen.getByLabelText(copy.name)).toHaveValue(NAME);

    await press();
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    // A taken handle is confirmed: the list is read again and shows the record.
    expect(revalidatePath).toHaveBeenCalledWith(path);
    expect(sent(0)[0]).toMatchObject({ name: NAME, slug: suggestHandle(kind, NAME) });
    expect(sent(1)[0]).toEqual(sent(0)[0]);
    // A refusal must not be replayed later: every press has a key of its own.
    expect(sent(1)[1]).not.toBe(sent(0)[1]);
  });

  it("asks for the same handle from a form opened again (Back, reload, a second tab)", async () => {
    create.mockResolvedValueOnce(lost).mockResolvedValueOnce(taken);
    const first = render(form());
    type(copy.name, NAME);
    await press();
    expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
    first.unmount();

    render(form());
    type(copy.name, ` ${NAME}  `);
    await press();
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    expect(sent(1)[0].slug).toBe(sent(0)[0].slug);
  });

  it("lets staff clear the handle and type their own; a box left empty follows the name again", () => {
    render(form());
    type(copy.name, NAME);
    const box = () => screen.getByLabelText(copy.slug);
    fireEvent.focus(box());
    type(copy.slug, "");
    expect(box()).toHaveValue("");
    type(copy.slug, "s");
    expect(box()).toHaveValue("s");
    type(copy.slug, "");
    fireEvent.blur(box());
    expect(box()).toHaveValue(suggestHandle(kind, NAME));
  });

  it("refuses an empty handle with a message on the screen, and creates nothing", async () => {
    render(form());
    type(copy.name, NAME);
    type(copy.slug, "");
    await act(async () => {
      fireEvent.submit(screen.getByLabelText(copy.slug).closest("form") as HTMLFormElement);
    });
    expect((await screen.findAllByText(en.formErrors.invalid)).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(copy.slug)).toHaveAttribute("aria-invalid", "true");
    expect(create).not.toHaveBeenCalled();
  });
});

describe.each(forms)("an answer that confirms nothing about a $kind", ({ create, copy, form }) => {
  it.each([
    ["a lost session", { outcome: "unauthorized" }],
    ["denied access", { outcome: "forbidden" }],
    ["a missing route", { outcome: "not_found" }],
    ["a refused field", { outcome: "invalid", message: "no", fields: [] }],
    ["another conflict", { outcome: "conflict", message: "Idempotency-Key is in use" }],
    ["no answer", lost],
  ])("reads no list again after %s", async (_what, answer) => {
    create.mockResolvedValue(answer);
    render(form());
    type(copy.name, NAME);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(screen.getByLabelText(copy.name)).toHaveValue(NAME);
  });
});

describe.each(forms.slice(0, 2))("a $kind once stored", ({ path, create, copy, form }) => {
  const press = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
  const sent = (n: number) => create.mock.calls[n] as [Record<string, unknown>, string];

  it("keeps a typed handle through a refusal, and empties the form once the record exists", async () => {
    create.mockResolvedValueOnce(taken).mockResolvedValueOnce({ outcome: "ok", data: { id: "1" } });
    render(form());
    type(copy.name, NAME);
    type(copy.slug, "my-handle");
    await press();
    expect(await screen.findByText(en.formErrors.handleTaken)).toBeVisible();
    expect(screen.getByLabelText(copy.slug)).toHaveValue("my-handle");

    type(copy.slug, "my-handle-2");
    revalidatePath.mockClear();
    await press();
    expect(await screen.findByRole("status")).toBeVisible();
    expect(revalidatePath).toHaveBeenCalledWith(path);
    expect(sent(1)[0]).toMatchObject({ name: NAME, slug: "my-handle-2" });
    await waitFor(() => expect(screen.getByLabelText(copy.name)).toHaveValue(""));
    expect(screen.getByLabelText(copy.slug)).toHaveValue("");
  });
});

describe("a category under a parent", () => {
  it("keeps the parent after a lost answer, so that the same record is asked for", async () => {
    api.createCategory.mockResolvedValue(lost);
    const copy = en.categoryCreateForm;
    render(<CategoryCreateForm categories={parents} t={en} />);
    fireEvent.change(screen.getByLabelText(copy.name), { target: { value: NAME } });
    fireEvent.change(screen.getByLabelText(copy.parentId), { target: { value: PARENT } });
    for (let n = 1; n <= 2; n += 1) {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.submit }));
      });
      expect(await screen.findByText(en.formErrors.maybeSaved)).toBeVisible();
      expect(api.createCategory).toHaveBeenCalledTimes(n);
      expect(screen.getByLabelText(copy.parentId)).toHaveValue(PARENT);
    }
    const slug = suggestHandle("category", NAME, { scope: PARENT });
    expect(slug).not.toBe(suggestHandle("category", NAME));
    for (const [input] of api.createCategory.mock.calls) {
      expect(input).toEqual({ name: NAME, slug, parentId: PARENT });
    }
  });

  // A handle is unique in the whole shop and the same name may stand under two parents, so the
  // parent is part of the code: leaving it out on purpose asks for another record.
  it("asks for another handle when the form is opened again and the parent left out", async () => {
    api.createCategory.mockResolvedValue(lost);
    const copy = en.categoryCreateForm;
    const press = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: copy.submit }));
      });
    const first = render(<CategoryCreateForm categories={parents} t={en} />);
    type(copy.name, NAME);
    type(copy.parentId, PARENT);
    await press();
    first.unmount();
    render(<CategoryCreateForm categories={parents} t={en} />);
    type(copy.name, NAME);
    await press();
    const [under, atRoot] = api.createCategory.mock.calls.map(([input]) => input);
    expect(under).toMatchObject({ parentId: PARENT });
    expect(atRoot).toMatchObject({ parentId: undefined, slug: suggestHandle("category", NAME) });
    expect(atRoot.slug).not.toBe(under.slug);
  });
});

describe("spaces around a handle that was typed", () => {
  // As the live version does: brands and categories send them on to be refused, collections trim.
  it.each([
    [forms[0], " shoes "],
    [forms[1], " shoes "],
    [forms[2], "shoes"],
  ] as const)("$0.kind sends %j", async ({ create, copy, form }, sentSlug) => {
    create.mockResolvedValue(lost);
    render(form());
    type(copy.name, "Shoes");
    type(copy.slug, " shoes ");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({ slug: sentSlug });
  });
});

describe("a form sent before the page was ready", () => {
  it("has no handle yet and is refused: nothing is created that could be created twice", async () => {
    const data = new FormData();
    data.set("name", NAME);
    data.set("slug", "");
    const state: FormState = await createBrandAction({ status: "idle" }, data);
    expect(state).toMatchObject({ status: "error", fieldErrors: { slug: en.formErrors.invalid } });
    expect(api.createBrand).not.toHaveBeenCalled();
  });

  it("has the new sentences in Arabic too", () => {
    expect(ar.formErrors.maybeSaved).toBe(
      "مش متأكدين إنها اتحفظت. اضغط الزرار تاني من غير ما تغيّر حاجة. ولو عايز تتأكد الأول، افتح القايمة في صفحة جديدة وسيب الصفحة دي زي ما هي.",
    );
    expect(ar.formErrors.handleTaken).not.toBe(en.formErrors.handleTaken);
    expect(ar.brandCreateForm.slugHint).toBe(ar.categoryCreateForm.slugHint);
    expect(ar.brandCreateForm.slugHint).not.toBe(en.brandCreateForm.slugHint);
  });
});
