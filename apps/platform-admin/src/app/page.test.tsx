import type { ReactNode } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import OverviewPage from "./page";

const store = vi.hoisted(() => ({ locale: undefined as string | undefined }));

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: () =>
    Promise.resolve({ name: "Staff User", role: "Platform admin", initials: "ST" }),
}));
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) =>
        name === "morbeh-locale" && store.locale !== undefined
          ? { name, value: store.locale }
          : undefined,
    }),
}));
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

beforeEach(() => {
  expect.hasAssertions();
  store.locale = undefined;
});

describe("OverviewPage", () => {
  it('renders the shell and an h1 "Overview", and nothing that looks like data', async () => {
    render(await OverviewPage());
    expect(screen.getByRole("heading", { level: 1, name: en.nav.overview })).toBeVisible();
    expect(screen.getByRole("main").children).toHaveLength(1);
    expect(screen.getByRole("link", { name: en.nav.overview })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("uses the verified session user", async () => {
    render(await OverviewPage());
    expect(screen.getByRole("button", { name: en.topbar.account })).toHaveTextContent("ST");
    fireEvent.keyDown(screen.getByRole("button", { name: en.topbar.account }), { key: "Enter" });
    const menu = await within(document.body).findByRole("menu");
    expect(
      within(menu).getByText("Staff User", { selector: "span[dir=auto]" }),
    ).toBeInTheDocument();
    expect(within(menu).getByText("Platform admin")).toBeInTheDocument();
  });

  it("renders the Arabic heading for the ar cookie", async () => {
    store.locale = "ar";
    render(await OverviewPage());
    expect(screen.getByRole("heading", { level: 1, name: ar.nav.overview })).toBeVisible();
  });
});
