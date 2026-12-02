import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import {
  ProductSelectCheckbox,
  ProductsSelectionProvider,
  useProductsSelection,
} from "./products-selection";

const nav = vi.hoisted(() => ({ search: "" }));

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}));

beforeEach(() => {
  expect.hasAssertions();
  nav.search = "";
});
afterEach(cleanup);

function Harness() {
  const selection = useProductsSelection();
  return (
    <>
      <ProductSelectCheckbox productId="p1" name="Plush Bear" t={en} />
      <ProductSelectCheckbox productId="p2" name="Plain Cup" t={en} />
      <output data-testid="ids">{selection.ids.join(",")}</output>
      <button type="button" onClick={() => selection.remove(["p1"])}>
        drop p1
      </button>
    </>
  );
}

function mount() {
  return render(
    <ProductsSelectionProvider>
      <Harness />
    </ProductsSelectionProvider>,
  );
}

describe("ProductsSelectionProvider", () => {
  it("selection clears on tab, filter, sort and page change", () => {
    const view = mount();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plush Bear" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plain Cup" }));
    expect(screen.getByTestId("ids")).toHaveTextContent("p1,p2");

    for (const next of [
      "status=draft",
      "status=draft&vendor=b1",
      "status=draft&vendor=b1&sort=created_asc",
      "status=draft&vendor=b1&sort=created_asc&after=p9&stack=",
    ]) {
      nav.search = next;
      view.rerender(
        <ProductsSelectionProvider>
          <Harness />
        </ProductsSelectionProvider>,
      );
      expect(screen.getByTestId("ids")).toHaveTextContent("");
      fireEvent.click(screen.getByRole("checkbox", { name: "Select Plush Bear" }));
      expect(screen.getByTestId("ids")).toHaveTextContent("p1");
    }
  });

  it("a refresh of the same URL keeps the selection, so failed products stay selected and listed", () => {
    const view = mount();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plush Bear" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plain Cup" }));

    // the server action revalidates: the page re-renders with new props but the same URL
    view.rerender(
      <ProductsSelectionProvider>
        <Harness />
      </ProductsSelectionProvider>,
    );
    expect(screen.getByTestId("ids")).toHaveTextContent("p1,p2");

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "drop p1" }));
    });
    expect(screen.getByTestId("ids")).toHaveTextContent("p2");
    expect(screen.getByRole("checkbox", { name: "Select Plain Cup" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Select Plush Bear" })).not.toBeChecked();
  });

  it("going back to an earlier URL does not revive its old selection", () => {
    nav.search = "status=draft";
    const view = mount();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plush Bear" }));

    nav.search = "status=archived";
    view.rerender(
      <ProductsSelectionProvider>
        <Harness />
      </ProductsSelectionProvider>,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Plain Cup" }));

    nav.search = "status=draft";
    view.rerender(
      <ProductsSelectionProvider>
        <Harness />
      </ProductsSelectionProvider>,
    );
    expect(screen.getByTestId("ids")).toHaveTextContent("");
  });
});
