import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { ProductMediaCard } from "./media-card";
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

function draw(mode: "create" | "edit" = "edit", media?: "existing" | "new") {
  const page = (current: ProductDetailDto) => (
    <>
      <button type="button">outside</button>
      <ProductEditor
        mode={mode}
        product={mode === "edit" ? current : null}
        brands={[]}
        categories={[]}
        defaultCurrency="EGP"
        weightUnit="kg"
        t={en}
        locale="en"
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
                    t={en}
                    formId={PRODUCT_FORM_ID}
                  />
                ),
              }
        }
      />
    </>
  );
  const view = render(page(product));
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
