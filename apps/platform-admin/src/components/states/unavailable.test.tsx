import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { Unavailable, unavailableReasonLabel } from "./unavailable";

beforeEach(() => {
  expect.hasAssertions();
});

describe("unavailableReasonLabel", () => {
  it("maps each known reason to its label and everything else to unknown", () => {
    const labels = en.states.unavailable;
    expect(unavailableReasonLabel("read_failed", labels)).toBe(labels.readFailed);
    expect(unavailableReasonLabel("not_configured", labels)).toBe(labels.notConfigured);
    expect(unavailableReasonLabel("something_new", labels)).toBe(labels.unknown);
    expect(unavailableReasonLabel("", labels)).toBe(labels.unknown);
  });
});

describe("Unavailable", () => {
  it("renders the label and the reason, never 0", () => {
    const { container } = render(
      <Unavailable reason="read_failed" labels={en.states.unavailable} />,
    );
    expect(container).toHaveTextContent("Not available");
    expect(container).toHaveTextContent("Couldn't be read right now");
    expect(container.textContent).not.toMatch(/\b0\b/);
    expect(container.textContent).not.toBe("");
  });

  it("puts the reason in the tooltip title and keeps the reason readable by screen readers", () => {
    render(<Unavailable reason="not_configured" labels={en.states.unavailable} />);
    expect(screen.getByTitle(en.states.unavailable.notConfigured)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(en.states.unavailable.notConfigured))).toHaveClass(
      "sr-only",
    );
  });

  it("renders the Arabic labels", () => {
    const { container } = render(
      <Unavailable reason="read_failed" labels={ar.states.unavailable} />,
    );
    expect(container).toHaveTextContent(ar.states.unavailable.label);
    expect(container).toHaveTextContent(ar.states.unavailable.readFailed);
  });

  it("an unrecognised reason reads as unknown, not blank", () => {
    const { container } = render(<Unavailable reason="whatever" labels={en.states.unavailable} />);
    expect(container).toHaveTextContent(en.states.unavailable.unknown);
  });
});
