import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RouterContext } from "next/dist/shared/lib/router-context.shared-runtime";
import type { NextRouter } from "next/router";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { CategoryDto } from "@/lib/api/categories";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { ProductMediaCard } from "./media-card";
import type * as PageFieldsModule from "./page-fields";
import { PRODUCT_FORM_ID, ProductEditor } from "./product-editor";

const actions = vi.hoisted(() => ({
  saveProductAction: vi.fn(),
  createProductAction: vi.fn(),
  duplicateProductAction: vi.fn(),
  uploadProductImageAction: vi.fn(),
  attachProductMediaAction: vi.fn(),
  detachProductMediaAction: vi.fn(),
  reorderProductMediaAction: vi.fn(),
  updateMediaAltAction: vi.fn(),
}));
vi.mock("@/app/products/actions", () => actions);
const wake = vi.hoisted(() => vi.fn());
vi.mock("@/components/wake-while-pending", () => ({ WakeWhilePending: wake }));
/** Runs right after the next read of the page: what is typed between that read and a redraw. */
const afterRead = vi.hoisted(() => ({ run: null as (() => void) | null }));
vi.mock("./page-fields", async (original) => {
  const actual = await original<typeof PageFieldsModule>();
  return {
    ...actual,
    readPageFields: () => {
      const fields = actual.readPageFields();
      const run = afterRead.run;
      afterRead.run = null;
      run?.();
      return fields;
    },
  };
});
vi.mock("@/lib/media/prepare-image", () => ({
  prepareImage: async (file: File) => ({ ok: true, file }),
}));

const product: ProductDetailDto = {
  id: "p1",
  sku: "P-ABC123",
  name: "Plush Bear",
  slug: "plush-bear",
  status: "draft",
  scheduledAt: null,
  brandId: null,
  categoryIds: [],
  options: [],
  seoTitle: null,
  seoDescription: null,
  description: "Soft and cuddly",
  productType: null,
  tags: [],
  mediaAssetIds: [],
  variants: [
    {
      id: "v1",
      sku: "SKU-1",
      priceAmountMinor: 15050,
      currency: "EGP",
      selection: null,
      compareAtAmountMinor: null,
      costAmountMinor: null,
      barcode: null,
      weightGrams: null,
      requiresShipping: true,
      taxable: true,
      tracksInventory: true,
      inventoryPolicy: "deny",
    },
  ],
};

const stock: StockView = {
  locations: [{ id: "w1", name: "Shop" }],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: { w1: { v1: { onHand: 5, reserved: 0, available: 5 } } },
};

const t = en.productEditor;

const router = {
  pathname: "/products/new",
  asPath: "/products/new",
  prefetch: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
} as unknown as NextRouter;

function draw(
  mode: "create" | "edit" = "edit",
  media?: "existing" | "new",
  first: ProductDetailDto = product,
  categories: readonly CategoryDto[] = [],
  locale: "en" | "ar" = "en",
) {
  const dictionary = locale === "ar" ? ar : en;
  const page = (current: ProductDetailDto) => (
    <RouterContext.Provider value={router}>
      <button type="button">outside</button>
      <ProductEditor
        mode={mode}
        product={mode === "edit" ? current : null}
        brands={[]}
        categories={categories}
        defaultCurrency="EGP"
        weightUnit="kg"
        t={dictionary}
        locale={locale}
        stock={stock}
        storefrontUrl={null}
        slots={
          media === undefined
            ? {}
            : {
                media: (
                  <ProductMediaCard
                    productId={media === "new" ? null : "p1"}
                    productName="Plush Bear"
                    media={[]}
                    t={dictionary}
                    formId={PRODUCT_FORM_ID}
                  />
                ),
              }
        }
      />
    </RouterContext.Provider>
  );
  const view = render(page(first));
  return { refresh: (next: ProductDetailDto) => view.rerender(page(next)) };
}

/** Lets the comparison the page puts off run. */
const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 10)));

async function type(label: string, value: string) {
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
  await settled();
}

const unsaved = () => screen.queryByText(t.unsaved);
const saveButton = () => screen.getByRole("button", { name: t.save });
const posted = (call: number) => actions.saveProductAction.mock.calls[call]![1] as FormData;

/** A save whose answer the test gives when it chooses. */
function heldSave() {
  let release: (state: FormState) => void = () => undefined;
  actions.saveProductAction.mockImplementation(
    () =>
      new Promise<FormState>((resolve) => {
        release = resolve;
      }),
  );
  return (state: FormState = { status: "success" }) =>
    act(async () => {
      release(state);
    });
}

async function press() {
  const calls = actions.saveProductAction.mock.calls.length;
  fireEvent.click(saveButton());
  await waitFor(() => expect(actions.saveProductAction).toHaveBeenCalledTimes(calls + 1));
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("ProductEditor after a save that was typed into while it ran", () => {
  async function typedMeanwhile() {
    const answer = heldSave();
    const view = draw();
    await type(t.title, "Bear B");
    await press();
    await type(t.title, "Bear C");
    await answer();
    view.refresh({ ...product, name: "Bear B" });
    await settled();
    return answer;
  }

  it("keeps the later text unsaved and sends it with the next save", async () => {
    const answer = await typedMeanwhile();

    expect(screen.getByLabelText(t.title)).toHaveValue("Bear C");
    expect(unsaved()).toBeInTheDocument();
    expect(screen.queryByText(t.saved)).not.toBeInTheDocument();

    await press();
    expect(posted(1).get("title")).toBe("Bear C");
    // React keeps an action that never ends open for every test after it.
    await answer();
  });

  it("is clean once the later text is typed back to what was sent", async () => {
    await typedMeanwhile();

    await type(t.title, "Bear B");

    expect(unsaved()).not.toBeInTheDocument();
    expect(saveButton()).toBeDisabled();
  });

  it("is clean when nothing was typed meanwhile, whatever the server made of a value", async () => {
    const answer = heldSave();
    const view = draw();
    await type(t.price, "200");
    await type(t.title, "Bear B ");
    await press();
    await answer();
    view.refresh({
      ...product,
      name: "Bear B",
      variants: [{ ...product.variants[0]!, priceAmountMinor: 20000 }],
    });
    await settled();

    expect(unsaved()).not.toBeInTheDocument();
    expect(screen.getByText(t.saved)).toBeInTheDocument();
  });

  it("keeps the old values as the saved ones after a refusal", async () => {
    const answer = heldSave();
    draw();
    await type(t.title, "Bear B");
    await press();
    await type(t.title, "Bear C");
    await answer({ status: "error", message: "Refused", fieldErrors: {} });

    expect(unsaved()).toBeInTheDocument();
    await type(t.title, product.name);
    expect(unsaved()).not.toBeInTheDocument();
  });
});

describe("ProductEditor when the product arrives anew without a save", () => {
  const repriced = {
    ...product,
    variants: [{ ...product.variants[0]!, priceAmountMinor: 99900 }],
  };

  it("adopts it on a page with no change", async () => {
    const view = draw();

    view.refresh(repriced);
    await settled();

    expect(unsaved()).not.toBeInTheDocument();
    await type(t.title, "Unsent");
    await type(t.title, product.name);
    expect(unsaved()).not.toBeInTheDocument();
  });

  it("keeps an unsent edit unsaved, until it is undone by hand", async () => {
    const view = draw();
    await type(t.title, "Unsent");

    view.refresh(repriced);
    await settled();

    expect(screen.getByLabelText(t.title)).toHaveValue("Unsent");
    expect(unsaved()).toBeInTheDocument();
    await type(t.title, product.name);
    expect(unsaved()).not.toBeInTheDocument();
  });

  it("does not stay unsaved for the fields the server removed and created", async () => {
    const view = draw();
    await type(t.title, "Unsent");

    view.refresh({
      ...product,
      options: [{ name: "Size", values: ["S"] }],
      variants: [{ ...product.variants[0]!, selection: { Size: "S" } }],
    });
    await settled();

    expect(unsaved()).toBeInTheDocument();
    await type(t.title, product.name);
    expect(unsaved()).not.toBeInTheDocument();
  });
});

describe("ProductEditor changes that come with no event inside the page", () => {
  it("a tag committed by leaving its box", async () => {
    draw();
    const box = screen.getByLabelText(t.tags);
    fireEvent.input(box, { target: { value: "toys" } });
    await settled();
    expect(unsaved()).not.toBeInTheDocument();

    fireEvent.blur(box, { relatedTarget: screen.getByRole("button", { name: "outside" }) });
    await settled();

    expect(unsaved()).toBeInTheDocument();
  });

  async function drop(media: "existing" | "new") {
    let finish: (result: unknown) => void = () => undefined;
    actions.uploadProductImageAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    actions.attachProductMediaAction.mockResolvedValue({ status: "success" });
    draw(media === "new" ? "create" : "edit", media);
    fireEvent.drop(screen.getByTestId("media-dropzone"), {
      dataTransfer: { files: [new File(["x"], "a.png", { type: "image/png" })], types: ["Files"] },
    });
    await waitFor(() => expect(actions.uploadProductImageAction).toHaveBeenCalled());
    await settled();
    expect(unsaved()).not.toBeInTheDocument();
    await act(async () => {
      finish({
        status: "ok",
        image: { id: "img-1", url: "https://cdn.example.test/1.webp", alt: null },
      });
    });
    await settled();
  }

  it("an image that finishes uploading on a new product", async () => {
    await drop("new");

    expect(unsaved()).toBeInTheDocument();
  });

  it("but not the images of an existing product, which save themselves", async () => {
    await drop("existing");

    expect(unsaved()).not.toBeInTheDocument();
  });
});

describe("ProductEditor when the product arrives anew before an edit was compared", () => {
  const repriced = {
    ...product,
    variants: [{ ...product.variants[0]!, priceAmountMinor: 99900 }],
  };

  it("keeps what was typed just before as unsaved", async () => {
    const view = draw();
    await settled();

    fireEvent.input(screen.getByLabelText(t.title), { target: { value: "Unsent" } });
    view.refresh(repriced);
    await settled();

    expect(unsaved()).toBeInTheDocument();
    await type(t.title, product.name);
    expect(unsaved()).not.toBeInTheDocument();
  });

  it("keeps what was typed between a save's answer and its redraw as unsaved", async () => {
    const answer = heldSave();
    draw();
    await type(t.title, "Bear B");
    await press();
    await settled();
    afterRead.run = () =>
      fireEvent.input(screen.getByLabelText(t.title), { target: { value: "Bear C" } });

    await answer();
    await settled();

    expect(screen.getByLabelText(t.title)).toHaveValue("Bear C");
    expect(unsaved()).toBeInTheDocument();
    await type(t.title, "Bear B");
    expect(unsaved()).not.toBeInTheDocument();
  });

  it("keeps a category ticked here when the server adds another", async () => {
    const categories = [
      { id: "c-x", name: "Kept", slug: "kept", parentId: null },
      { id: "c-y", name: "Ticked", slug: "ticked", parentId: null },
    ];
    const assigned = { ...product, categoryIds: ["c-x"] };
    const view = draw("edit", undefined, assigned, categories);
    fireEvent.click(screen.getByRole("checkbox", { name: "Ticked" }));
    await settled();

    view.refresh({ ...assigned, categoryIds: ["c-x", "c-added"] });
    await settled();

    expect(unsaved()).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Ticked" }));
    await settled();
    expect(unsaved()).not.toBeInTheDocument();
  });
});

describe("ProductEditor tags when the product arrives anew", () => {
  const box = () => screen.getByLabelText(t.tags);
  const removeButton = (tag: string) =>
    screen.queryByRole("button", { name: t.removeTag.replace("{tag}", tag) });

  async function add(tag: string) {
    fireEvent.change(box(), { target: { value: tag } });
    fireEvent.keyDown(box(), { key: "Enter" });
    await settled();
  }

  it("keeps the tag added, and the one half typed, while a save ran", async () => {
    const answer = heldSave();
    const view = draw();
    await add("alpha");
    await press();
    await add("beta");
    fireEvent.change(box(), { target: { value: "gam" } });

    await answer();
    view.refresh({ ...product, tags: ["alpha"] });
    await settled();

    expect(removeButton("alpha")).toBeInTheDocument();
    expect(removeButton("beta")).toBeInTheDocument();
    expect(box()).toHaveValue("gam");
    expect(unsaved()).toBeInTheDocument();
    await press();
    expect(posted(1).get("tags")).toBe("alpha, beta");
    await answer();
  });

  it("takes the server's tags while none was changed here", async () => {
    const view = draw();

    view.refresh({ ...product, tags: ["from-server"] });
    await settled();

    expect(removeButton("from-server")).toBeInTheDocument();
    expect(unsaved()).not.toBeInTheDocument();
  });
});

describe("ProductEditor while a new product is being created", () => {
  const frozen = () => screen.getByLabelText(t.title).closest("[inert]");

  function heldCreate() {
    let release: (state: FormState) => void = () => undefined;
    actions.createProductAction.mockImplementation(
      () =>
        new Promise<FormState>((resolve) => {
          release = resolve;
        }),
    );
    return (state: FormState) =>
      act(async () => {
        release(state);
      });
  }

  async function pressCreate() {
    fireEvent.click(screen.getByRole("button", { name: t.create }));
    await waitFor(() => expect(actions.createProductAction).toHaveBeenCalled());
  }

  it("takes no input from the press, and takes it again after a refusal", async () => {
    const answer = heldCreate();
    draw("create");
    await type(t.title, "New");
    expect(frozen()).toBeNull();

    await pressCreate();
    expect(frozen()).not.toBeNull();

    await answer({ status: "error", message: "Refused", fieldErrors: {} });
    expect(frozen()).toBeNull();
  });

  it("stays locked after a success and does not allow creating twice", async () => {
    const answer = heldCreate();
    draw("create");
    await type(t.title, "New");
    await pressCreate();

    await answer({ status: "success" });

    expect(frozen()).not.toBeNull();
    expect(screen.getByRole("button", { name: t.create })).toBeDisabled();
    fireEvent.submit(document.getElementById(PRODUCT_FORM_ID)!);
    expect(actions.createProductAction).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["en", "Open products"],
    ["ar", "افتح المنتجات"],
  ] as const)(
    "shows a products link outside the lock ten seconds after success (%s)",
    async (locale, label) => {
      const answer = heldCreate();
      draw("create", undefined, product, [], locale);
      const title = locale === "ar" ? ar.productEditor.title : t.title;
      await type(title, "New");
      fireEvent.click(
        screen.getByRole("button", { name: locale === "ar" ? ar.productEditor.create : t.create }),
      );
      await waitFor(() => expect(actions.createProductAction).toHaveBeenCalled());
      vi.useFakeTimers();
      try {
        await answer({ status: "success" });
        act(() => vi.advanceTimersByTime(9999));
        expect(screen.queryByRole("link", { name: label })).toBeNull();
        act(() => vi.advanceTimersByTime(1));
        const link = screen.getByRole("link", { name: label });
        expect(link).toHaveAttribute("href", "/products");
        const click = createEvent.click(link, { button: 0 });
        fireEvent(link, click);
        expect(click.defaultPrevented).toBe(false);
        expect(link.closest("[inert]")).toBeNull();
        expect(screen.getByLabelText(title).closest('[role="presentation"]')).not.toContainElement(
          link,
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["en", "Open the product"],
    ["ar", "افتح المنتج"],
  ] as const)("offers the exact partial recovery destination (%s)", async (locale, label) => {
    const answer = heldCreate();
    const dict = locale === "ar" ? ar : en;
    draw("create", undefined, product, [], locale);
    await type(dict.productEditor.title, "New");
    fireEvent.click(screen.getByRole("button", { name: dict.productEditor.create }));
    await waitFor(() => expect(actions.createProductAction).toHaveBeenCalled());
    vi.useFakeTimers();
    try {
      const target = "/products/new-1?saved=partial&stock=w1%3A6";
      await answer({ status: "success", redirectTo: target, partial: true } as FormState);
      act(() => vi.advanceTimersByTime(10_000));
      const link = screen.getByRole("link", { name: label });
      expect(link).toHaveAttribute("href", target);
      expect(link.closest("[inert]")).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent(dict.productEditor.partiallySaved);
      expect(screen.queryByText(dict.productEditor.saved)).toBeNull();
      fireEvent.submit(document.getElementById(PRODUCT_FORM_ID)!);
      expect(actions.createProductAction).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers the created product for a complete creation", async () => {
    const answer = heldCreate();
    draw("create");
    await type(t.title, "New");
    await pressCreate();
    vi.useFakeTimers();
    try {
      await answer({ status: "success", redirectTo: "/products/new-1" });
      act(() => vi.advanceTimersByTime(10_000));
      const link = screen.getByRole("link", { name: "Open the product" });
      expect(link).toHaveAttribute("href", "/products/new-1");
      const click = createEvent.click(link, { button: 0 });
      fireEvent(link, click);
      expect(click.defaultPrevented).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reloads a created page only when restored from the back-forward cache", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const answer = heldCreate();
      draw("create");
      await type(t.title, "New");
      await pressCreate();
      await answer({ status: "success" });
      act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false })));
      expect(error).not.toHaveBeenCalled();
      act(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      expect(error).toHaveBeenCalledWith(expect.stringContaining("LocationImpl.reload"), undefined);
    } finally {
      error.mockRestore();
    }
  });

  it("wakes while the separate duplicate form is pending", async () => {
    let release: (value: FormState) => void = () => undefined;
    actions.duplicateProductAction.mockImplementation(
      () =>
        new Promise<FormState>((resolve) => {
          release = resolve;
        }),
    );
    draw();
    wake.mockClear();
    fireEvent.click(screen.getByRole("button", { name: t.duplicate }));
    await waitFor(() => expect(wake).toHaveBeenCalledWith({ pending: true }, undefined));
    await act(async () => release({ status: "error", message: "Refused", fieldErrors: {} }));
    expect(wake).toHaveBeenLastCalledWith({ pending: false }, undefined);
  });

  it("is not done to an existing product while it saves", async () => {
    const answer = heldSave();
    draw();
    await type(t.title, "Bear B");
    await press();

    expect(frozen()).toBeNull();
    await answer();
  });
});

describe("ProductEditor creating while an image is on its way", () => {
  const image = { id: "img-1", url: "https://cdn.example.test/1.webp", alt: null };

  /** An upload whose answer the test gives when it chooses. */
  function heldUpload() {
    let finish: (result: unknown) => void = () => undefined;
    actions.uploadProductImageAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    return (result: unknown) =>
      act(async () => {
        finish(result);
      });
  }

  async function startUpload() {
    fireEvent.drop(screen.getByTestId("media-dropzone"), {
      dataTransfer: { files: [new File(["x"], "a.png", { type: "image/png" })], types: ["Files"] },
    });
    await waitFor(() => expect(actions.uploadProductImageAction).toHaveBeenCalled());
    await settled();
  }

  /** What Enter in a box does, whatever the button says. */
  const submitByKey = async () => {
    fireEvent.submit(document.getElementById(PRODUCT_FORM_ID)!);
    await settled();
  };
  const createButton = () => screen.getByRole("button", { name: t.create });

  it("holds Create back and says why, then sends the image once it is there", async () => {
    const finish = heldUpload();
    actions.createProductAction.mockResolvedValue({
      status: "error",
      message: "x",
      fieldErrors: {},
    });
    draw("create", "new");
    await type(t.title, "New");
    await startUpload();

    expect(createButton()).toBeDisabled();
    expect(screen.getByText(t.imagesUploading)).toBeInTheDocument();
    await submitByKey();
    expect(actions.createProductAction).not.toHaveBeenCalled();

    await finish({ status: "ok", image });
    await settled();

    expect(screen.queryByText(t.imagesUploading)).not.toBeInTheDocument();
    fireEvent.click(createButton());
    await waitFor(() => expect(actions.createProductAction).toHaveBeenCalled());
    const data = actions.createProductAction.mock.calls[0]![1] as FormData;
    expect(data.getAll("mediaAssetId")).toEqual(["img-1"]);
  });

  it("says why in Arabic too", async () => {
    heldUpload();
    draw("create", "new", product, [], "ar");
    await startUpload();

    expect(screen.getByText(ar.productEditor.imagesUploading)).toBeInTheDocument();
  });

  it("is not held by an upload that failed", async () => {
    const finish = heldUpload();
    actions.createProductAction.mockResolvedValue({
      status: "error",
      message: "x",
      fieldErrors: {},
    });
    draw("create", "new");
    await type(t.title, "New");
    await startUpload();

    await finish({ status: "error", reason: "failed" });
    await settled();

    expect(createButton()).toBeEnabled();
    fireEvent.click(createButton());
    await waitFor(() => expect(actions.createProductAction).toHaveBeenCalled());
  });

  it("leaves the Save of an existing product alone", async () => {
    heldUpload();
    draw("edit", "existing");
    await type(t.title, "Bear B");
    await startUpload();

    expect(saveButton()).toBeEnabled();
    expect(screen.queryByText(t.imagesUploading)).not.toBeInTheDocument();
  });
});
