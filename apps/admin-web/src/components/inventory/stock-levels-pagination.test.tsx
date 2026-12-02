import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { StockLevelsPagination } from "./stock-levels-pagination";

const nav = vi.hoisted(() => ({ push: vi.fn(), search: "" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(nav.search),
}));

beforeEach(() => {
  expect.hasAssertions();
  nav.push.mockReset();
  nav.search = "";
});

describe("StockLevelsPagination", () => {
  it("Next uses endCursor and stack; Previous pops the stack", () => {
    nav.search = "q=tee";
    const { unmount } = render(<StockLevelsPagination hasNextPage endCursor="v50" t={en} />);
    expect(screen.getByRole("button", { name: /Previous/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee&stack=&after=v50");
    unmount();

    nav.search = "q=tee&stack=%2Cv50&after=v100";
    const second = render(<StockLevelsPagination hasNextPage endCursor="v150" t={en} />);
    fireEvent.click(screen.getByRole("button", { name: /Next/ }));
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee&stack=%2Cv50%2Cv100&after=v150");
    second.unmount();

    nav.search = "q=tee&stack=%2Cv50&after=v100";
    render(<StockLevelsPagination hasNextPage={false} endCursor={null} t={en} />);
    expect(screen.getByRole("button", { name: /Next/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /Previous/ }));
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee&stack=&after=v50");
  });

  it("Previous from the second page returns to page 1 with no cursor", () => {
    nav.search = "q=tee&stack=&after=v50";
    render(<StockLevelsPagination hasNextPage={false} endCursor={null} t={en} />);
    fireEvent.click(screen.getByRole("button", { name: /Previous/ }));
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee");
  });

  it("pagination renders on an empty later page", () => {
    nav.search = "after=v50&stack=";
    render(<StockLevelsPagination hasNextPage={false} endCursor={null} t={en} />);
    expect(screen.getByRole("button", { name: /Previous/ })).toBeEnabled();
  });

  it("renders nothing on page 1 with no next page", () => {
    const { container } = render(
      <StockLevelsPagination hasNextPage={false} endCursor={null} t={en} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
