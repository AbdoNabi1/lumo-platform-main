import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { expectPlainSignOutAnchors, linkSpy } from "@/test/next-link-mock";
import ForbiddenPage from "./page";

vi.mock("next/link", () => import("@/test/next-link-mock"));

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

beforeEach(() => {
  expect.hasAssertions();
  store.locale = undefined;
  linkSpy.mockClear();
});

describe("ForbiddenPage", () => {
  it("renders the English copy and a plain sign-out anchor, with no shell", async () => {
    render(await ForbiddenPage());
    expect(screen.getByRole("heading", { level: 1, name: en.forbidden.title })).toBeVisible();
    expect(screen.getByText(en.forbidden.body)).toBeVisible();
    const signOut = screen.getByRole("link", { name: en.forbidden.signOut });
    expect(signOut).toHaveAttribute("href", "/logout");
    expectPlainSignOutAnchors(document.body, 1);
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("renders Arabic right-to-left when the locale cookie says ar", async () => {
    store.locale = "ar";
    const { container } = render(await ForbiddenPage());
    expect(screen.getByRole("heading", { level: 1, name: ar.forbidden.title })).toBeVisible();
    expect(container.querySelector("main")).toHaveAttribute("dir", "rtl");
    expect(screen.getByRole("link", { name: ar.forbidden.signOut })).toHaveAttribute(
      "href",
      "/logout",
    );
    expectPlainSignOutAnchors(document.body, 1);
  });

  it("falls back to English for an unknown locale cookie", async () => {
    store.locale = "fr";
    const { container } = render(await ForbiddenPage());
    expect(screen.getByRole("heading", { level: 1, name: en.forbidden.title })).toBeVisible();
    expect(container.querySelector("main")).toHaveAttribute("dir", "ltr");
  });
});
