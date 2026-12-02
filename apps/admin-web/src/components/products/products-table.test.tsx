import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ProductListItemDto } from "@/lib/api/products";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { ProductsSelectionProvider, useProductsSelection } from "./products-selection";
import { ProductsTable } from "./products-table";

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(""),
}));

beforeEach(() => {
  expect.hasAssertions();
});

const row = (overrides: Partial<ProductListItemDto> = {}): ProductListItemDto => ({
  id: "p1",
  sku: "P-1",
  name: "Plush Bear",
  slug: "plush-bear",
  status: "published",
  variantCount: 1,
  priceAmountMinor: 15000,
  currency: "EGP",
  brandId: null,
  productType: null,
  tags: [],
  trackedVariantCount: null,
  stockAvailable: null,
  ...overrides,
});

const rowOf = (name: string) => screen.getByRole("row", { name: new RegExp(name) });

describe("ProductsTable thumbnails (Plan 2C-3)", () => {
  it("shows the featured image before the title, described by its alt text", () => {
    render(
      <ProductsTable
        products={[
          row({
            featuredImage: {
              id: "m1",
              url: "https://cdn.example.test/bear.webp",
              alt: "A brown bear",
              width: 10,
              height: 10,
            },
          }),
        ]}
        t={en}
        locale="en"
      />,
    );
    const img = within(rowOf("Plush Bear")).getByRole("img", { name: "A brown bear" });
    expect(img).toHaveAttribute("src", "https://cdn.example.test/bear.webp");
  });

  it("falls back to the product title when the image has no alt text", () => {
    render(
      <ProductsTable
        products={[
          row({
            featuredImage: {
              id: "m1",
              url: "https://cdn.example.test/b.webp",
              alt: null,
              width: null,
              height: null,
            },
          }),
        ]}
        t={en}
        locale="en"
      />,
    );
    expect(
      within(rowOf("Plush Bear")).getByRole("img", { name: "Plush Bear" }),
    ).toBeInTheDocument();
  });

  it("shows a placeholder, not an img, for a product without pictures — including an older API", () => {
    render(
      <ProductsTable
        products={[row({ featuredImage: null }), row({ id: "p2", name: "Plain Cup", sku: "P-2" })]}
        t={en}
        locale="en"
      />,
    );
    expect(screen.queryAllByRole("img")).toHaveLength(0);
  });
});

describe("ProductsTable Inventory column (T7, W3a-D1)", () => {
  it("Stock column renders stockSummaryLabel", () => {
    render(
      <ProductsTable
        products={[
          row({ variantCount: 3, trackedVariantCount: 3, stockAvailable: 42 }),
          row({
            id: "p2",
            name: "Plain Cup",
            variantCount: 1,
            trackedVariantCount: 1,
            stockAvailable: 12,
          }),
          row({
            id: "p3",
            name: "Old Mug",
            variantCount: 1,
            trackedVariantCount: 0,
            stockAvailable: null,
          }),
          row({
            id: "p4",
            name: "Empty Jar",
            variantCount: 2,
            trackedVariantCount: 2,
            stockAvailable: 0,
          }),
          row({ id: "p5", name: "Hidden Pot", trackedVariantCount: null, stockAvailable: null }),
        ]}
        t={en}
        locale="en"
      />,
    );

    expect(screen.getByRole("columnheader", { name: "Inventory" })).toBeInTheDocument();
    expect(within(rowOf("Plush Bear")).getByText("42 in stock for 3 variants")).toBeInTheDocument();
    expect(within(rowOf("Plain Cup")).getByText("12 in stock")).toBeInTheDocument();
    expect(within(rowOf("Old Mug")).getByText("Inventory not tracked")).toBeInTheDocument();
    expect(within(rowOf("Hidden Pot")).getByText("—", { selector: "td" })).toBeInTheDocument();
    const empty = within(rowOf("Empty Jar")).getByText("0 in stock for 2 variants");
    expect(empty).toHaveClass("text-destructive");
    expect(within(rowOf("Plain Cup")).getByText("12 in stock")).not.toHaveClass("text-destructive");
  });

  it("reads in Arabic with the locale's plural forms", () => {
    render(
      <ProductsTable
        products={[row({ variantCount: 2, trackedVariantCount: 2, stockAvailable: 5 })]}
        t={ar}
        locale="ar"
      />,
    );
    expect(
      within(screen.getByRole("row", { name: /Plush Bear/ })).getByText(/في المخزون لمتغيرين/),
    ).toBeInTheDocument();
  });

  it("product names sit in <bdi dir=auto> and the SKU is left-to-right", () => {
    render(<ProductsTable products={[row({ name: "Plush Bear" })]} t={en} locale="en" />);
    const name = screen.getByText("Plush Bear");
    expect(name.tagName).toBe("BDI");
    expect(name).toHaveAttribute("dir", "auto");
    expect(screen.getByText("P-1")).toHaveAttribute("dir", "ltr");
  });
});

describe("ProductsTable selection (T7)", () => {
  it("checkbox column only for roles that can publish or archive", () => {
    const { unmount } = render(<ProductsTable products={[row()]} t={en} locale="en" />);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    unmount();

    render(
      <ProductsSelectionProvider>
        <ProductsTable products={[row()]} t={en} locale="en" selectable />
      </ProductsSelectionProvider>,
    );
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(
      screen.getByRole("checkbox", { name: "Select all products on this page" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select Plush Bear" })).toBeInTheDocument();
  });

  it("select all on page selects exactly this page's products and clears them again", () => {
    function Probe() {
      return <output data-testid="count">{useProductsSelection().ids.join(",")}</output>;
    }
    render(
      <ProductsSelectionProvider>
        <ProductsTable
          products={[row(), row({ id: "p2", name: "Plain Cup", sku: "P-2" })]}
          t={en}
          locale="en"
          selectable
        />
        <Probe />
      </ProductsSelectionProvider>,
    );
    const all = screen.getByRole("checkbox", { name: "Select all products on this page" });
    fireEvent.click(all);
    expect(screen.getByTestId("count")).toHaveTextContent("p1,p2");
    expect(all).toBeChecked();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plain Cup" }));
    expect(screen.getByTestId("count")).toHaveTextContent("p1");
    expect(all).not.toBeChecked();
    expect((all as HTMLInputElement).indeterminate).toBe(true);

    fireEvent.click(all);
    expect(screen.getByTestId("count")).toHaveTextContent("p1,p2");
    fireEvent.click(all);
    expect(screen.getByTestId("count")).toHaveTextContent("");
  });

  it("a 51st selection is refused with the tooMany message", () => {
    const many = Array.from({ length: 51 }, (_, index) =>
      row({ id: `p${index + 1}`, name: `Item ${index + 1}`, sku: `S-${index + 1}` }),
    );
    function Probe() {
      const selection = useProductsSelection();
      return (
        <>
          <output data-testid="count">{selection.ids.length}</output>
          {selection.notice === "tooMany" && <p role="alert">too many</p>}
        </>
      );
    }
    render(
      <ProductsSelectionProvider>
        <ProductsTable products={many} t={en} locale="en" selectable />
        <Probe />
      </ProductsSelectionProvider>,
    );
    for (let index = 1; index <= 50; index += 1) {
      fireEvent.click(screen.getByRole("checkbox", { name: `Select Item ${index}` }));
    }
    expect(screen.getByTestId("count")).toHaveTextContent("50");
    expect(screen.queryByRole("alert")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select Item 51" }));
    expect(screen.getByTestId("count")).toHaveTextContent("50");
    expect(screen.getByRole("alert")).toHaveTextContent("too many");
    expect(screen.getByRole("checkbox", { name: "Select Item 51" })).not.toBeChecked();
  });
});
