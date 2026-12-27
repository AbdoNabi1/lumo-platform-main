import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { flushSync } from "react-dom";
import { en } from "@/messages/en";
import type { ProductDetailDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { ProductEditor } from "./product-editor";

vi.mock("@/app/products/actions", () => ({
  saveProductAction: vi.fn(),
  createProductAction: vi.fn(),
  duplicateProductAction: vi.fn(),
}));

/**
 * In a browser, React's pending updates are flushed between one listener of an event and the next
 * one up the tree. jsdom never does that, so an element between the editor and React's own listener
 * does it here. A listener that sets state before React has read a controlled field then shows: the
 * field gets its old value back.
 */
function flushBetweenListeners(element: HTMLElement | null): void {
  if (element === null) return;
  for (const name of ["input", "change", "click", "keyup"]) {
    element.addEventListener(name, () => flushSync(() => undefined));
  }
}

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

function draw(mode: "create" | "edit") {
  render(
    <div ref={flushBetweenListeners}>
      <ProductEditor
        mode={mode}
        product={mode === "edit" ? product : null}
        brands={[]}
        categories={[]}
        defaultCurrency="EGP"
        weightUnit="kg"
        t={en}
        locale="en"
        stock={stock}
        storefrontUrl={null}
        slots={{}}
      />
    </div>,
  );
}

const type = (label: string, value: string) =>
  fireEvent.input(screen.getByLabelText(label), { target: { value } });

describe("ProductEditor keeps what is typed on a page with no unsaved change", () => {
  it.each([t.title, t.price, t.compareAtPrice, t.costPerItem, t.brand])(
    "%s of a new product",
    async (label) => {
      draw("create");

      type(label, "7");

      expect(screen.getByLabelText(label)).toHaveValue("7");
      expect(await screen.findByText(t.unsaved)).toBeInTheDocument();
    },
  );

  it("an existing product's title and price, and it is saved again once undone", async () => {
    draw("edit");

    type(t.price, "150.507");
    expect(screen.getByLabelText(t.price)).toHaveValue("150.507");
    expect(await screen.findByText(t.unsaved)).toBeInTheDocument();

    type(t.price, "150.50");
    await waitFor(() => expect(screen.queryByText(t.unsaved)).not.toBeInTheDocument());

    type(t.title, "Plush Bear XL");
    expect(screen.getByLabelText(t.title)).toHaveValue("Plush Bear XL");
    expect(await screen.findByText(t.unsaved)).toBeInTheDocument();
  });

  // What the click removes leaves the form only when React has drawn the page again.
  it("a tag, added with Enter and removed by its button", async () => {
    draw("edit");
    const field = screen.getByLabelText(t.tags);
    fireEvent.input(field, { target: { value: "toys" } });
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.keyUp(field, { key: "Enter" });
    expect(await screen.findByText(t.unsaved)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: t.removeTag.replace("{tag}", "toys") }));

    await waitFor(() => expect(screen.queryByText(t.unsaved)).not.toBeInTheDocument());
  });

  // The menu is drawn outside the editor's own DOM: only React's tree leads back to it.
  it("the status, changed in its menu and changed back", async () => {
    draw("edit");
    const choose = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: new RegExp(`^${t.statusCard}: `) }), {
        key: "Enter",
      });
      fireEvent.click(await screen.findByRole("menuitemradio", { name: new RegExp(`^${name}`) }));
    };

    await choose(en.productStatus.unlisted);
    expect(await screen.findByText(t.unsaved)).toBeInTheDocument();

    await choose(en.productStatus.draft);
    await waitFor(() => expect(screen.queryByText(t.unsaved)).not.toBeInTheDocument());
  });

  it("the charge-tax switch, switched off and on again", async () => {
    draw("edit");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(t.chargeTax) }));
    const tax = screen.getByRole("switch", { name: t.chargeTax });

    fireEvent.click(tax);
    expect(tax).not.toBeChecked();
    expect(await screen.findByText(t.unsaved)).toBeInTheDocument();

    fireEvent.click(tax);
    expect(tax).toBeChecked();
    await waitFor(() => expect(screen.queryByText(t.unsaved)).not.toBeInTheDocument());
  });
});
