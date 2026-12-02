import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { ProductsToolbar } from "./products-toolbar";

const nav = vi.hoisted(() => ({ push: vi.fn(), search: "" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const vendors = [
  { id: "b1", name: "Nile Cotton" },
  { id: "b2", name: "Delta Looms" },
];

beforeEach(() => {
  expect.hasAssertions();
  nav.push.mockReset();
  nav.search = "";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("ProductsToolbar", () => {
  it("vendor from the brands list, type and tag text inputs, sort select", () => {
    render(<ProductsToolbar t={en} vendors={vendors} />);

    const vendor = screen.getByLabelText("Vendor");
    expect([...vendor.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "All vendors",
      "Nile Cotton",
      "Delta Looms",
    ]);
    expect(screen.getByLabelText("Product type")).toHaveAttribute("type", "text");
    expect(screen.getByLabelText("Tag")).toHaveAttribute("type", "text");
    const sort = screen.getByLabelText("Sort by");
    expect([...sort.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      "Newest first",
      "Oldest first",
    ]);
    expect(sort).toHaveValue("created_desc");
    const status = screen.getByLabelText("Status");
    expect(
      [...status.querySelectorAll("option")].map((option) => option.getAttribute("value")),
    ).toEqual(["", "draft", "scheduled", "published", "unlisted", "archived"]);
  });

  it("every change drops after/stack and keeps unrelated params", () => {
    nav.search = "q=tee&tag=summer&after=p9&stack=p1,p5&status=draft";
    render(<ProductsToolbar t={en} vendors={vendors} />);

    fireEvent.change(screen.getByLabelText("Vendor"), { target: { value: "b2" } });
    expect(nav.push).toHaveBeenLastCalledWith("/products?q=tee&tag=summer&status=draft&vendor=b2");

    fireEvent.change(screen.getByLabelText("Sort by"), { target: { value: "created_asc" } });
    expect(nav.push).toHaveBeenLastCalledWith(
      "/products?q=tee&tag=summer&status=draft&sort=created_asc",
    );

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "archived" } });
    expect(nav.push).toHaveBeenLastCalledWith("/products?q=tee&tag=summer&status=archived");

    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "" } });
    expect(nav.push).toHaveBeenLastCalledWith("/products?q=tee&tag=summer");
    for (const [url] of nav.push.mock.calls) {
      expect(url as string).not.toMatch(/after=|stack=/);
    }
  });

  it("type and tag are debounced 350 ms, trimmed, and keep unrelated params", () => {
    vi.useFakeTimers();
    nav.search = "vendor=b1&after=p5&stack=p1";
    render(<ProductsToolbar t={en} vendors={vendors} />);

    const type = screen.getByLabelText("Product type");
    fireEvent.change(type, { target: { value: "Shi" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.change(type, { target: { value: "Shirts " } });
    act(() => {
      vi.advanceTimersByTime(349);
    });
    expect(nav.push).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(nav.push).toHaveBeenCalledTimes(1);
    expect(nav.push).toHaveBeenCalledWith("/products?vendor=b1&type=Shirts");

    fireEvent.change(screen.getByLabelText("Tag"), { target: { value: "summer" } });
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(nav.push).toHaveBeenLastCalledWith("/products?vendor=b1&tag=summer");
  });

  it("the search box keeps working: debounced q", () => {
    vi.useFakeTimers();
    nav.search = "status=draft";
    render(<ProductsToolbar t={en} vendors={vendors} />);

    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "bear" } });
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(nav.push).toHaveBeenCalledWith("/products?status=draft&q=bear");
  });

  it("shows the current URL values and offers Clear filters only while filtering", () => {
    nav.search = "q=tee&status=draft&vendor=b1&type=Shirts&tag=summer&sort=created_asc";
    const { unmount } = render(<ProductsToolbar t={en} vendors={vendors} />);
    expect(screen.getByLabelText("Status")).toHaveValue("draft");
    expect(screen.getByLabelText("Vendor")).toHaveValue("b1");
    expect(screen.getByLabelText("Product type")).toHaveValue("Shirts");
    expect(screen.getByLabelText("Tag")).toHaveValue("summer");
    expect(screen.getByLabelText("Sort by")).toHaveValue("created_asc");

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(nav.push).toHaveBeenCalledWith("/products?sort=created_asc");
    unmount();

    nav.search = "sort=created_asc";
    render(<ProductsToolbar t={en} vendors={vendors} />);
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("a vendor id missing from the list stays selectable; no vendors and no vendor param hides the filter", () => {
    nav.search = "vendor=b9";
    const { unmount } = render(<ProductsToolbar t={en} vendors={[]} />);
    expect(screen.getByLabelText("Vendor")).toHaveValue("b9");
    unmount();

    nav.search = "";
    render(<ProductsToolbar t={en} vendors={[]} />);
    expect(screen.queryByLabelText("Vendor")).toBeNull();
  });
});
