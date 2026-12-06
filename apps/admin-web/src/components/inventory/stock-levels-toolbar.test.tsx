import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { StockLevelsToolbar } from "./stock-levels-toolbar";

const nav = vi.hoisted(() => ({ push: vi.fn(), search: "" }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: nav.push }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const locations = [
  { id: "w1", name: "Main shop", status: "active" as const },
  { id: "w2", name: "Old depot", status: "inactive" as const },
];

beforeEach(() => {
  expect.hasAssertions();
  nav.push.mockReset();
  nav.search = "";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("StockLevelsToolbar", () => {
  it("location change pushes ?location= and drops after and stack", () => {
    nav.search = "q=tee&after=v3&stack=v1,v2";
    render(<StockLevelsToolbar t={en} locations={locations} />);

    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "w1" } });

    expect(nav.push).toHaveBeenCalledTimes(1);
    expect(nav.push).toHaveBeenCalledWith("/inventory?q=tee&location=w1");
  });

  it("lists All locations first and marks an inactive location", () => {
    render(<StockLevelsToolbar t={en} locations={locations} />);
    const options = screen.getAllByRole("option").map((option) => option.textContent);
    expect(options).toEqual(["All locations", "Main shop", "Old depot (inactive)"]);
  });

  it("choosing All locations removes the location param", () => {
    nav.search = "location=w1&tracked=true";
    render(<StockLevelsToolbar t={en} locations={locations} />);
    expect(screen.getByLabelText("Location")).toHaveValue("w1");

    fireEvent.change(screen.getByLabelText("Location"), { target: { value: "" } });
    expect(nav.push).toHaveBeenCalledWith("/inventory?tracked=true");
  });

  it("q is debounced 350 ms and keeps unrelated params", () => {
    vi.useFakeTimers();
    nav.search = "location=w1&after=v5&stack=v1";
    render(<StockLevelsToolbar t={en} locations={locations} />);

    const input = screen.getByRole("searchbox");
    fireEvent.change(input, { target: { value: "bl" } });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.change(input, { target: { value: "blue " } });
    act(() => {
      vi.advanceTimersByTime(349);
    });
    expect(nav.push).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(nav.push).toHaveBeenCalledTimes(1);
    expect(nav.push).toHaveBeenCalledWith("/inventory?location=w1&q=blue");
  });

  it("Tracked only checked → tracked=true; unchecked → param omitted", () => {
    nav.search = "q=tee&after=v2";
    const { unmount } = render(<StockLevelsToolbar t={en} locations={locations} />);
    const toggle = screen.getByRole("checkbox", { name: "Tracked only" });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee&tracked=true");
    unmount();

    nav.search = "q=tee&tracked=true";
    render(<StockLevelsToolbar t={en} locations={locations} />);
    const checked = screen.getByRole("checkbox", { name: "Tracked only" });
    expect(checked).toBeChecked();
    fireEvent.click(checked);
    expect(nav.push).toHaveBeenLastCalledWith("/inventory?q=tee");
  });

  it("shows the URL's search text", () => {
    nav.search = "q=mug";
    render(<StockLevelsToolbar t={en} locations={locations} />);
    expect(screen.getByRole("searchbox")).toHaveValue("mug");
  });
});
