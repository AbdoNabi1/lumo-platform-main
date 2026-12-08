import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { AppShell } from "./app-shell";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
}));
vi.mock("next/link", () => ({
  default: ({
    children,
    href,
    ...rest
  }: {
    children: ReactNode;
    href: string;
    "aria-current"?: "page";
    className?: string;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const user = { name: "owner@morbeh.example", role: "Platform admin", initials: "OW" };

function renderShell(activeNavId = "overview", t: Dictionary = en, locale: "en" | "ar" = "en") {
  return render(
    <AppShell t={t} locale={locale} activeNavId={activeNavId} user={user}>
      <p>page body</p>
    </AppShell>,
  );
}

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  cleanup();
});

describe("AppShell", () => {
  it("renders on the lumo-canvas root with a sidebar, a topbar and the page body in <main>", () => {
    const { container } = renderShell();
    expect(container.firstElementChild).toHaveClass("lumo-canvas", "flex", "min-h-dvh");
    expect(container.querySelector("aside")).toBeInTheDocument();
    expect(container.querySelector("header")).toBeInTheDocument();
    expect(within(screen.getByRole("main")).getByText("page body")).toBeInTheDocument();
  });

  it("keeps admin-web's responsive contract: icon rail at md, full sidebar at lg, drawer below", () => {
    const { container } = renderShell();
    const aside = container.querySelector("aside")!;
    expect(aside).toHaveClass("hidden", "md:flex", "md:w-[76px]", "lg:w-[240px]", "border-e");
    expect(screen.getByRole("button", { name: en.nav.openMenu })).toHaveClass("md:hidden");
  });

  it("names the product 'Morbeh Platform' in the sidebar and the mobile brand row", () => {
    renderShell();
    expect(screen.getAllByText("Morbeh Platform").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("Morbeh — Dashboard")).toBeNull();
  });

  it("lists exactly Overview and Merchants in the navigation", () => {
    const { container } = renderShell();
    const nav = within(container.querySelector("aside")!).getByRole("navigation", {
      name: en.nav.primary,
    });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Overview", "Merchants"]);
  });

  it("highlights the active section", () => {
    const { container } = renderShell("merchants");
    const nav = within(container.querySelector("aside")!).getByRole("navigation");
    expect(within(nav).getByRole("link", { name: "Merchants" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("link", { name: "Overview" })).not.toHaveAttribute("aria-current");
  });

  it("offers the language switch and the account menu in the topbar", () => {
    renderShell();
    const header = screen.getByRole("banner");
    expect(within(header).getByRole("button", { name: en.topbar.language })).toBeInTheDocument();
    expect(within(header).getByRole("button", { name: en.topbar.account })).toBeInTheDocument();
  });

  it("renders in Arabic with the Arabic product name and nav", () => {
    const { container } = renderShell("overview", ar, "ar");
    expect(screen.getAllByText("منصة مربح").length).toBeGreaterThanOrEqual(2);
    const nav = within(container.querySelector("aside")!).getByRole("navigation", {
      name: ar.nav.primary,
    });
    expect(within(nav).getByRole("link", { name: ar.nav.merchants })).toBeInTheDocument();
  });

  it("uses logical properties only (no physical left/right/margin/padding utilities)", () => {
    const { container } = renderShell();
    const html = container.innerHTML;
    expect(html).not.toMatch(/(^|[ "'])(ml|mr|pl|pr)-\d/);
    expect(html).not.toMatch(/(^|[ "'])(left|right)-\d/);
    expect(html).not.toMatch(/text-(left|right)/);
    expect(html).toContain("ms-auto");
  });
});
