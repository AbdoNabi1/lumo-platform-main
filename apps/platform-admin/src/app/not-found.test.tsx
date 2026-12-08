import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import NotFound from "./not-found";

const store = vi.hoisted(() => ({ locale: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) =>
        name === "morbeh-locale" && store.locale !== undefined
          ? { name, value: store.locale }
          : undefined,
    }),
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeEach(() => {
  expect.hasAssertions();
  store.locale = undefined;
});

describe("NotFound", () => {
  it("renders the English copy with a way back to the overview, and no shell", async () => {
    render(await NotFound());
    expect(screen.getByRole("heading", { level: 1, name: en.notFound.title })).toBeVisible();
    expect(screen.getByText(en.notFound.body)).toBeVisible();
    expect(screen.getByRole("link", { name: en.notFound.backToOverview })).toHaveAttribute(
      "href",
      "/",
    );
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("renders Arabic right-to-left for the ar cookie", async () => {
    store.locale = "ar";
    const { container } = render(await NotFound());
    expect(screen.getByRole("heading", { level: 1, name: ar.notFound.title })).toBeVisible();
    expect(screen.getByRole("link", { name: ar.notFound.backToOverview })).toBeVisible();
    expect(container.querySelector("main")).toHaveAttribute("dir", "rtl");
  });
});
