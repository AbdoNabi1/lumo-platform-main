import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { expectPlainSignOutAnchors, linkSpy } from "@/test/next-link-mock";
import { AccountMenu } from "./account-menu";

vi.mock("next/link", () => import("@/test/next-link-mock"));

const USER = { name: "me@morbeh.example", role: "Platform admin", initials: "ME" };

async function open(t: Dictionary): Promise<HTMLElement> {
  render(<AccountMenu t={t} user={USER} />);
  fireEvent.keyDown(screen.getByRole("button", { name: t.topbar.account }), { key: "Enter" });
  return await within(document.body).findByRole("menu");
}

beforeEach(() => {
  expect.hasAssertions();
  cleanup();
  linkSpy.mockClear();
});

describe("AccountMenu", () => {
  it("shows who is signed in and a sign-out item pointing at /logout", async () => {
    const menu = await open(en);
    expect(within(menu).getByText(USER.name)).toBeInTheDocument();
    expect(within(menu).getByText(USER.role)).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: en.topbar.signOut })).toHaveAttribute(
      "href",
      "/logout",
    );
  });

  it("renders sign-out as a plain anchor, never a next/link Link (Link would prefetch /logout)", async () => {
    const menu = await open(en);
    expectPlainSignOutAnchors(menu, 1);
    expect(within(menu).getByRole("menuitem", { name: en.topbar.signOut }).tagName).toBe("A");
  });

  it("offers nothing but sign-out (no password or two-step items in PA-1)", async () => {
    const menu = await open(en);
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(1);
  });

  it("reads in Arabic", async () => {
    const menu = await open(ar);
    expect(within(menu).getByRole("menuitem", { name: ar.topbar.signOut })).toHaveAttribute(
      "href",
      "/logout",
    );
  });

  it("the name is direction-neutral (dir=auto) so an Arabic or Latin name reads correctly", async () => {
    const menu = await open(en);
    expect(within(menu).getByText(USER.name)).toHaveAttribute("dir", "auto");
  });
});
