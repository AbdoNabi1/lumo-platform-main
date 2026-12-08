import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { isNavItemActive, PRIMARY_NAV } from "./navigation";
import { SidebarNav } from "./sidebar-nav";

beforeEach(() => {
  expect.hasAssertions();
});

describe("PRIMARY_NAV", () => {
  it("lists exactly Overview (/) and Merchants (/merchants)", () => {
    expect(PRIMARY_NAV.map((item) => [item.id, item.href])).toEqual([
      ["overview", "/"],
      ["merchants", "/merchants"],
    ]);
  });

  it("labels each item in both locales", () => {
    expect(PRIMARY_NAV.map((item) => item.label(en))).toEqual(["Overview", "Merchants"]);
    expect(PRIMARY_NAV.map((item) => item.label(ar))).toEqual([ar.nav.overview, ar.nav.merchants]);
  });

  it("treats the merchant (360) page as part of the Merchants section only", () => {
    const [overview, merchants] = PRIMARY_NAV as [
      (typeof PRIMARY_NAV)[number],
      (typeof PRIMARY_NAV)[number],
    ];
    expect(isNavItemActive(merchants, "merchant")).toBe(true);
    expect(isNavItemActive(overview, "merchant")).toBe(false);
    expect(isNavItemActive(merchants, "merchants")).toBe(true);
    expect(isNavItemActive(overview, "merchants")).toBe(false);
  });
});

describe("SidebarNav", () => {
  it("marks the active link with aria-current=page and no other", () => {
    render(<SidebarNav t={en} activeId="overview" />);
    const nav = screen.getByRole("navigation", { name: en.nav.primary });
    expect(within(nav).getByRole("link", { name: "Overview" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Merchants" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("keeps Merchants highlighted on the Merchant 360 page", () => {
    render(<SidebarNav t={en} activeId="merchant" />);
    expect(screen.getByRole("link", { name: "Merchants" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("link", { name: "Overview" })).not.toHaveAttribute("aria-current");
  });

  it("has nothing active on an unlisted page (not found, forbidden)", () => {
    render(<SidebarNav t={en} activeId="" />);
    for (const link of screen.getAllByRole("link")) {
      expect(link).not.toHaveAttribute("aria-current");
    }
  });

  it("renders Arabic labels and links to / and /merchants", () => {
    render(<SidebarNav t={ar} activeId="merchants" />);
    expect(screen.getByRole("link", { name: ar.nav.overview })).toHaveAttribute("href", "/");
    expect(screen.getByRole("link", { name: ar.nav.merchants })).toHaveAttribute(
      "href",
      "/merchants",
    );
  });

  it("collapsible rail hides labels visually below lg but keeps them for screen readers", () => {
    render(<SidebarNav t={en} activeId="overview" collapsible />);
    expect(screen.getByText("Overview")).toHaveClass("max-lg:sr-only");
  });
});
