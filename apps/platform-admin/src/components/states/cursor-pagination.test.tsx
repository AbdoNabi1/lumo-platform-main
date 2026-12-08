import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { CursorPagination } from "./cursor-pagination";

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: "/merchants",
  query: "",
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.query),
}));

beforeEach(() => {
  expect.hasAssertions();
  nav.push.mockReset();
  nav.query = "";
});

function renderPagination(props: { hasNextPage: boolean; endCursor: string | null }) {
  return render(<CursorPagination {...props} labels={en.pagination} />);
}

function previousButton(): HTMLElement {
  return screen.getByRole("button", { name: en.pagination.previous });
}

function nextButton(): HTMLElement {
  return screen.getByRole("button", { name: en.pagination.next });
}

describe("CursorPagination", () => {
  it("renders nothing on page 1 when there is no next page", () => {
    const { container } = renderPagination({ hasNextPage: false, endCursor: null });
    expect(container).toBeEmptyDOMElement();
  });

  it("on page 1 with a next page: Previous is disabled and Next is enabled", () => {
    renderPagination({ hasNextPage: true, endCursor: "c2" });
    expect(previousButton()).toBeDisabled();
    expect(nextButton()).toBeEnabled();
  });

  it("walks page 1 → 2 → 3 → back → back through the URL", () => {
    // page 1 → 2
    const first = renderPagination({ hasNextPage: true, endCursor: "c2" });
    fireEvent.click(nextButton());
    expect(nav.push).toHaveBeenLastCalledWith("/merchants?stack=&after=c2");
    first.unmount();

    // page 2 → 3
    nav.query = "stack=&after=c2";
    const second = renderPagination({ hasNextPage: true, endCursor: "c3" });
    fireEvent.click(nextButton());
    expect(nav.push).toHaveBeenLastCalledWith("/merchants?stack=c2&after=c3");
    second.unmount();

    // page 3 → back to page 2
    nav.query = "stack=c2&after=c3";
    const third = renderPagination({ hasNextPage: false, endCursor: null });
    fireEvent.click(previousButton());
    expect(nav.push).toHaveBeenLastCalledWith("/merchants?after=c2");
    third.unmount();

    // page 2 → back to page 1 (both params removed)
    nav.query = "after=c2";
    renderPagination({ hasNextPage: true, endCursor: "c3" });
    fireEvent.click(previousButton());
    expect(nav.push).toHaveBeenLastCalledWith("/merchants?");
  });

  it("preserves q and status on every move", () => {
    nav.query = "q=a&status=active";
    const first = renderPagination({ hasNextPage: true, endCursor: "c2" });
    fireEvent.click(nextButton());
    const url = nav.push.mock.calls.at(-1)?.[0] as string;
    const next = new URLSearchParams(url.split("?")[1]);
    expect(next.get("q")).toBe("a");
    expect(next.get("status")).toBe("active");
    expect(next.get("after")).toBe("c2");
    first.unmount();

    nav.query = "q=a&status=active&stack=&after=c2";
    renderPagination({ hasNextPage: false, endCursor: null });
    fireEvent.click(previousButton());
    const back = new URLSearchParams((nav.push.mock.calls.at(-1)?.[0] as string).split("?")[1]);
    expect(back.get("q")).toBe("a");
    expect(back.get("status")).toBe("active");
    expect(back.has("after")).toBe(false);
  });

  it("renders an enabled Previous on an EMPTY later page (no next page, after present)", () => {
    nav.query = "stack=&after=c2";
    renderPagination({ hasNextPage: false, endCursor: null });
    expect(previousButton()).toBeEnabled();
    expect(nextButton()).toBeDisabled();
  });

  it("does not push when Next is clicked with no end cursor", () => {
    nav.query = "stack=&after=c2";
    renderPagination({ hasNextPage: true, endCursor: null });
    fireEvent.click(nextButton());
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("takes its labels from props (Arabic)", () => {
    nav.query = "stack=&after=c2";
    render(<CursorPagination hasNextPage endCursor="c3" labels={ar.pagination} />);
    expect(screen.getByRole("button", { name: ar.pagination.previous })).toBeEnabled();
    expect(screen.getByRole("button", { name: ar.pagination.next })).toBeEnabled();
  });
});
