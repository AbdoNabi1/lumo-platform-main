import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { ErrorPanel, StatePanel } from "./state-panel";

const nav = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: nav.refresh }),
}));

beforeEach(() => {
  expect.hasAssertions();
  nav.refresh.mockReset();
});

describe("StatePanel", () => {
  it("renders the icon and the message as a note", () => {
    render(<StatePanel icon={<svg data-testid="icon" />} message="No merchants yet" />);
    expect(screen.getByTestId("icon")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent("No merchants yet");
  });
});

describe("ErrorPanel", () => {
  it("shows the message and a Try again button that refreshes the page", () => {
    render(<ErrorPanel message={en.states.loadFailed} retryLabel={en.states.tryAgain} />);
    expect(screen.getByRole("note")).toHaveTextContent("Couldn't load");
    fireEvent.click(screen.getByRole("button", { name: en.states.tryAgain }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });

  it("shows Arabic copy and never a number", () => {
    const { container } = render(
      <ErrorPanel message={ar.states.loadFailed} retryLabel={ar.states.tryAgain} />,
    );
    expect(screen.getByRole("note")).toHaveTextContent(ar.states.loadFailed);
    expect(screen.getByRole("button", { name: ar.states.tryAgain })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\d/);
  });
});
