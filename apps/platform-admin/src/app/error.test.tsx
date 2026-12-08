import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import GlobalError from "./error";

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeEach(() => {
  expect.hasAssertions();
});

afterEach(() => {
  document.cookie = "morbeh-locale=; max-age=0; path=/";
});

describe("GlobalError", () => {
  it("shows a fixed message, never the error's own message", () => {
    const { container } = render(
      <GlobalError error={new Error("secret backend host db.internal")} reset={vi.fn()} />,
    );
    expect(screen.getByRole("heading", { level: 1, name: en.errorPage.title })).toBeVisible();
    expect(container.textContent).not.toContain("db.internal");
  });

  it("Try again calls reset and the second button goes back to the overview", () => {
    const reset = vi.fn();
    render(<GlobalError error={new Error("boom")} reset={reset} />);
    fireEvent.click(screen.getByRole("button", { name: en.errorPage.retry }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: en.errorPage.backToOverview })).toHaveAttribute(
      "href",
      "/",
    );
  });

  it("reads the locale cookie from the browser and renders Arabic right-to-left", () => {
    document.cookie = "morbeh-locale=ar; path=/";
    const { container } = render(<GlobalError error={new Error("boom")} reset={vi.fn()} />);
    expect(screen.getByRole("heading", { level: 1, name: ar.errorPage.title })).toBeVisible();
    expect(container.querySelector("main")).toHaveAttribute("dir", "rtl");
  });
});
