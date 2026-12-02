import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { ProductsStatusTabs } from "./products-status-tabs";

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(cleanup);

describe("ProductsStatusTabs", () => {
  it("All | Active | Draft | Archived as link tabs; clicking keeps q, vendor, type, tag and drops after and stack", () => {
    render(
      <ProductsStatusTabs
        params={{
          q: "tee",
          vendor: "b1",
          type: "Shirts",
          tag: "summer",
          status: "draft",
          after: "p9",
          stack: "p1,p5",
        }}
        t={en}
      />,
    );

    const tabs = screen.getAllByRole("link");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["All", "Active", "Draft", "Archived"]);
    expect(tabs.map((tab) => tab.getAttribute("href"))).toEqual([
      "/products?q=tee&vendor=b1&type=Shirts&tag=summer",
      "/products?status=published&q=tee&vendor=b1&type=Shirts&tag=summer",
      "/products?status=draft&q=tee&vendor=b1&type=Shirts&tag=summer",
      "/products?status=archived&q=tee&vendor=b1&type=Shirts&tag=summer",
    ]);
    for (const tab of tabs) {
      expect(tab.getAttribute("href")).not.toMatch(/after=|stack=/);
    }
  });

  it("aria-current on the active tab", () => {
    const { rerender } = render(<ProductsStatusTabs params={{}} t={en} />);
    expect(screen.getByRole("link", { name: "All" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Draft" })).not.toHaveAttribute("aria-current");

    rerender(<ProductsStatusTabs params={{ status: "published" }} t={en} />);
    expect(screen.getByRole("link", { name: "Active" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "All" })).not.toHaveAttribute("aria-current");

    rerender(<ProductsStatusTabs params={{ status: "archived" }} t={en} />);
    expect(screen.getByRole("link", { name: "Archived" })).toHaveAttribute("aria-current", "page");
  });

  it("an Unlisted or Scheduled filter (no tab of its own) leaves no tab current", () => {
    render(<ProductsStatusTabs params={{ status: "unlisted" }} t={en} />);
    expect(document.querySelectorAll('[aria-current="page"]')).toHaveLength(0);
  });

  it("the nav is labelled and the tab names are localized", () => {
    render(<ProductsStatusTabs params={{}} t={en} />);
    expect(screen.getByRole("navigation", { name: "Product status" })).toBeInTheDocument();
  });
});
