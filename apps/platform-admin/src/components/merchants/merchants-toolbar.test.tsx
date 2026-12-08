import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { MerchantsToolbar } from "./merchants-toolbar";

vi.mock("next/link", () => import("@/test/next-link-mock"));

beforeEach(() => {
  expect.hasAssertions();
});

function searchForm(): HTMLFormElement {
  const form = screen.getByRole("search");
  if (!(form instanceof HTMLFormElement)) throw new Error("the search landmark is not a form");
  return form;
}

describe("MerchantsToolbar", () => {
  it("is a plain GET form to /merchants (no client fetch)", () => {
    render(<MerchantsToolbar t={en} />);
    const form = searchForm();
    expect(form).toHaveAttribute("method", "get");
    expect(form).toHaveAttribute("action", "/merchants");
    expect(form).not.toHaveAttribute("onsubmit");
    const source = readFileSync(
      join(process.cwd(), "src/components/merchants/merchants-toolbar.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(/^\s*["']use client["']/m);
    expect(source).not.toMatch(/\bfetch\(/);
  });

  it("has a labelled search input named q and a submit button", () => {
    render(<MerchantsToolbar t={en} />);
    const input = screen.getByRole("searchbox", { name: en.merchants.toolbar.searchLabel });
    expect(input).toHaveAttribute("name", "q");
    expect(input).toHaveAttribute("maxlength", "200");
    expect(input).toHaveAttribute("placeholder", en.merchants.toolbar.searchPlaceholder);
    expect(input).toHaveValue("");
    const submit = screen.getByRole("button", { name: en.merchants.toolbar.submit });
    expect(submit).toHaveAttribute("type", "submit");
  });

  it("has a native status select named status with all statuses first", () => {
    render(<MerchantsToolbar t={en} />);
    const select = screen.getByRole("combobox", { name: en.merchants.toolbar.statusLabel });
    expect(select.tagName).toBe("SELECT");
    expect(select).toHaveAttribute("name", "status");
    const options = within(select)
      .getAllByRole("option")
      .map((option) => [option.getAttribute("value"), option.textContent]);
    expect(options).toEqual([
      ["", en.merchants.toolbar.allStatuses],
      ["active", en.merchants.status.active],
      ["suspended", en.merchants.status.suspended],
      ["cancelled", en.merchants.status.cancelled],
    ]);
    expect(select).toHaveValue("");
  });

  it("keeps the current search text and status selected", () => {
    render(<MerchantsToolbar t={en} q={'Alpha "Store"'} status="suspended" />);
    expect(screen.getByRole("searchbox")).toHaveValue('Alpha "Store"');
    expect(screen.getByRole("combobox")).toHaveValue("suspended");
  });

  it("never carries a cursor: a new search starts at page 1", () => {
    const { container } = render(<MerchantsToolbar t={en} q="alpha" status="active" />);
    expect(container.querySelector('input[name="after"], input[name="stack"]')).toBeNull();
    expect(container.querySelectorAll('input[type="hidden"]')).toHaveLength(0);
  });

  it("offers Clear filters only while a filter is set", () => {
    const { rerender } = render(<MerchantsToolbar t={en} />);
    expect(screen.queryByRole("link", { name: en.merchants.toolbar.clear })).toBeNull();
    rerender(<MerchantsToolbar t={en} q="alpha" />);
    expect(screen.getByRole("link", { name: en.merchants.toolbar.clear })).toHaveAttribute(
      "href",
      "/merchants",
    );
    rerender(<MerchantsToolbar t={en} status="cancelled" />);
    expect(screen.getByRole("link", { name: en.merchants.toolbar.clear })).toBeInTheDocument();
  });

  it("renders Arabic copy and only logical spacing classes", () => {
    const { container } = render(<MerchantsToolbar t={ar} />);
    expect(
      screen.getByRole("searchbox", { name: ar.merchants.toolbar.searchLabel }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ar.merchants.toolbar.submit })).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(/(^|[\s"'])(ml|mr|pl|pr)-\d|text-(left|right)/);
  });
});
