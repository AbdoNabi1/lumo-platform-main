import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ProductLineRow } from "./product-line";

// The row is shared by the draft editor and the edit of an order. jsdom lays nothing out: these pin the two rules that
// keep two products apart on a phone.
describe("ProductLineRow on a narrow screen", () => {
  const show = () =>
    render(
      <ProductLineRow
        imageUrl={null}
        title="Wooden Train Set"
        variantTitle={null}
        sku="TRAIN-1"
        price="EGP 1.00 each"
      >
        <button type="button">Remove</button>
      </ProductLineRow>,
    );

  it("wraps a long name instead of cutting it", () => {
    expect.hasAssertions();
    show();
    const name = screen.getByText("Wooden Train Set").parentElement;
    expect(name).not.toHaveClass("truncate");
    expect(name).toHaveClass("break-words", "min-w-0");
  });

  it("lines the name and the SKU up with the page, whatever language they are in", () => {
    expect.hasAssertions();
    show();
    // `dir` on the block itself would send a Latin SKU to the far side of an Arabic page
    for (const text of ["Wooden Train Set", "TRAIN-1"]) {
      const own = screen.getByText(text);
      expect(own.tagName).toBe("BDI");
      expect(own.closest("div")?.querySelector("p[dir], span[dir]")).toBeNull();
    }
  });

  it("puts the controls on their own row under the text", () => {
    expect.hasAssertions();
    show();
    expect(screen.getByRole("button").parentElement).toHaveClass("w-full", "sm:w-auto");
  });
});
