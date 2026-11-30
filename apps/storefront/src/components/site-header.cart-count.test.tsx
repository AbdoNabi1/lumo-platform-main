import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type * as PlatformUi from "@platform/ui";
import { FALLBACK_SHELL } from "@/lib/online-store";
import { en } from "@/messages/en";

vi.mock("@/components/locale-switch", () => ({ LocaleSwitch: () => <span>lang</span> }));
vi.mock("@platform/ui", async (original) => ({
  ...(await original<typeof PlatformUi>()),
  ThemeToggle: () => <span>theme-toggle</span>,
}));
const { SiteHeader } = await import("./site-header");

describe("SiteHeader and the cart count (cached shell)", () => {
  it("is a synchronous Server Component: it never awaits cart data", () => {
    expect.hasAssertions();
    expect(SiteHeader.constructor.name).toBe("Function");
    const result: unknown = SiteHeader({
      t: en,
      locale: "en",
      shell: FALLBACK_SHELL,
      previewToken: null,
    });
    expect(result).not.toBeInstanceOf(Promise);
  });

  it("does not import anything that reads a cart, cookies or the Runtime API", () => {
    expect.hasAssertions();
    const source = readFileSync(join(process.cwd(), "src/components/site-header.tsx"), "utf8");
    expect(source).not.toMatch(/next\/headers|runtime-api|lib\/cart"|resolveCurrentCart|cookies\(/);
    expect(source).not.toMatch(/^"use client"/m);
  });

  it("renders the cart link, with no bubble, until the browser has a cookie", () => {
    expect.hasAssertions();
    render(<SiteHeader t={en} locale="en" shell={FALLBACK_SHELL} previewToken={null} />);
    expect(screen.getByRole("link", { name: en.nav.cart })).toHaveAttribute("href", "/cart");
    expect(screen.queryByTestId("cart-count-badge")).toBeNull();
  });

  it("keeps the preview token on the cart link", () => {
    expect.hasAssertions();
    render(<SiteHeader t={en} locale="en" shell={FALLBACK_SHELL} previewToken="tok" />);
    expect(screen.getByRole("link", { name: en.nav.cart })).toHaveAttribute(
      "href",
      "/cart?preview=tok",
    );
  });
});
