import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { ModeOffPanel } from "./mode-off-panel";

beforeEach(() => {
  expect.hasAssertions();
});

describe("ModeOffPanel", () => {
  it("shows the English title and body", () => {
    render(<ModeOffPanel title={en.states.modeOff.title} body={en.states.modeOff.body} />);
    expect(screen.getByRole("heading", { level: 2, name: en.states.modeOff.title })).toBeVisible();
    expect(screen.getByRole("note")).toHaveTextContent(en.states.modeOff.body);
  });

  it("shows the Arabic title and body", () => {
    render(<ModeOffPanel title={ar.states.modeOff.title} body={ar.states.modeOff.body} />);
    expect(screen.getByRole("heading", { level: 2, name: ar.states.modeOff.title })).toBeVisible();
    expect(screen.getByRole("note")).toHaveTextContent(ar.states.modeOff.body);
  });

  it("offers no retry button and renders no numbers", () => {
    const { container } = render(
      <ModeOffPanel title={en.states.modeOff.title} body={en.states.modeOff.body} />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.textContent).not.toMatch(/\d/);
  });
});
