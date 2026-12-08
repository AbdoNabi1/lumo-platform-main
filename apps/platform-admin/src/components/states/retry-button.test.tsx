import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { RetryButton } from "./retry-button";

const nav = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: nav.refresh, push: nav.push }),
}));

beforeEach(() => {
  expect.hasAssertions();
  nav.refresh.mockReset();
  nav.push.mockReset();
});

describe("RetryButton", () => {
  it("calls router.refresh once when clicked, and navigates nowhere", () => {
    render(<RetryButton label={en.states.tryAgain} />);
    fireEvent.click(screen.getByRole("button", { name: en.states.tryAgain }));
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("shows the label it was given, in either locale", () => {
    const { rerender } = render(<RetryButton label={en.states.tryAgain} />);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    rerender(<RetryButton label={ar.states.tryAgain} />);
    expect(screen.getByRole("button", { name: ar.states.tryAgain })).toBeInTheDocument();
  });

  it("is a plain button, never a form submit", () => {
    render(<RetryButton label={en.states.tryAgain} />);
    expect(screen.getByRole("button")).toHaveAttribute("type", "button");
  });
});
