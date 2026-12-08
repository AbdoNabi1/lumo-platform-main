import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformSetupProgress } from "@/lib/api/platform";
import type * as FormatModule from "@/lib/format";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { SETUP } from "@/test/merchant-360-fixture";
import { SetupProgress } from "./setup-progress";

const mocks = vi.hoisted(() => ({ formatNumber: vi.fn() }));

// Records every (locale, value) the component formats, then delegates to the real formatter.
vi.mock("@/lib/format", async (importOriginal) => {
  const actual = await importOriginal<typeof FormatModule>();
  mocks.formatNumber.mockImplementation(actual.formatNumber);
  return { ...actual, formatNumber: mocks.formatNumber };
});

beforeEach(() => {
  expect.hasAssertions();
  mocks.formatNumber.mockClear();
});

/** The example of contract C5.3: payments and theme unknown, so total is 4 of 6 steps. */
const PARTIAL: PlatformSetupProgress = {
  siteType: "store",
  done: 0,
  total: 4,
  steps: [
    { id: "product", state: "not_done", reason: null },
    { id: "shipping", state: "not_done", reason: null },
    { id: "payments", state: "unknown", reason: "not_configured" },
    { id: "theme", state: "unknown", reason: "not_tracked" },
    { id: "domain", state: "not_done", reason: null },
    { id: "order", state: "not_done", reason: null },
  ],
};

describe("SetupProgress n of m", () => {
  it("shows 'n of m' from the DTO, with unknown steps left out of m", () => {
    const { container } = render(<SetupProgress setup={PARTIAL} locale="en" t={en} />);
    expect(container).toHaveTextContent("0 of 4 steps done");
    expect(container).not.toHaveTextContent("of 6");
  });

  it("shows all five tracked steps done as 5 of 5 (theme is the one not tracked)", () => {
    const { container } = render(<SetupProgress setup={SETUP} locale="en" t={en} />);
    expect(container).toHaveTextContent("5 of 5 steps done");
  });

  it("hands the locale and the raw DTO numbers to the formatter", () => {
    // `ar` and `en` can print the same digits on this ICU build, so only a spy pins the locale.
    render(<SetupProgress setup={PARTIAL} locale="ar" t={ar} />);
    expect(mocks.formatNumber.mock.calls.map(([locale, value]) => [locale, value])).toEqual([
      ["ar", 0],
      ["ar", 4],
    ]);
  });

  it("uses locale digits for the count", () => {
    const { container } = render(<SetupProgress setup={SETUP} locale="ar" t={ar} />);
    const text = ar.merchant360.setup.progress
      .replace("{done}", formatNumber("ar", 5))
      .replace("{total}", formatNumber("ar", 5));
    expect(container).toHaveTextContent(text);
  });
});

describe("SetupProgress steps", () => {
  it("lists tracked steps with Done / Not done in words", () => {
    render(<SetupProgress setup={PARTIAL} locale="en" t={en} />);
    const tracked = screen.getByRole("list", { name: en.merchant360.setup.stepsLabel });
    expect(within(tracked).getAllByRole("listitem")).toHaveLength(4);
    expect(within(tracked).getAllByText(en.merchant360.setup.notDone)).toHaveLength(4);
    expect(within(tracked).queryByText(en.merchant360.setup.step.payments)).toBeNull();
    expect(within(tracked).queryByText(en.merchant360.setup.step.theme)).toBeNull();
  });

  it("marks a done step with the word Done", () => {
    render(<SetupProgress setup={SETUP} locale="en" t={en} />);
    const tracked = screen.getByRole("list", { name: en.merchant360.setup.stepsLabel });
    expect(within(tracked).getAllByText(en.merchant360.setup.done)).toHaveLength(5);
  });

  it("lists every unknown step under 'Not tracked' with its reason, outside the count", () => {
    render(<SetupProgress setup={PARTIAL} locale="en" t={en} />);
    const untracked = screen.getByRole("list", { name: en.merchant360.setup.notTrackedTitle });
    const items = within(untracked).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent(en.merchant360.setup.step.payments);
    expect(items[0]).toHaveTextContent(en.states.unavailable.notConfigured);
    expect(items[1]).toHaveTextContent(en.merchant360.setup.step.theme);
    expect(items[1]).toHaveTextContent(en.merchant360.setup.notTrackedReason);
  });

  it("an unreadable step (read_failed) is also 'not tracked', never 'not done'", () => {
    const setup: PlatformSetupProgress = {
      siteType: "store",
      done: 4,
      total: 4,
      steps: [
        { id: "product", state: "done", reason: null },
        { id: "shipping", state: "done", reason: null },
        { id: "payments", state: "done", reason: null },
        { id: "theme", state: "unknown", reason: "not_tracked" },
        { id: "domain", state: "done", reason: null },
        { id: "order", state: "unknown", reason: "read_failed" },
      ],
    };
    render(<SetupProgress setup={setup} locale="en" t={en} />);
    const untracked = screen.getByRole("list", { name: en.merchant360.setup.notTrackedTitle });
    expect(within(untracked).getByText(en.merchant360.setup.step.order)).toBeVisible();
    expect(untracked).toHaveTextContent(en.states.unavailable.readFailed);
    const tracked = screen.getByRole("list", { name: en.merchant360.setup.stepsLabel });
    expect(within(tracked).queryByText(en.merchant360.setup.step.order)).toBeNull();
  });

  it("a lead site shows only theme (not tracked) and domain", () => {
    const setup: PlatformSetupProgress = {
      siteType: "lead_site",
      done: 1,
      total: 1,
      steps: [
        { id: "theme", state: "unknown", reason: "not_tracked" },
        { id: "domain", state: "done", reason: null },
      ],
    };
    const { container } = render(<SetupProgress setup={setup} locale="en" t={en} />);
    expect(container).toHaveTextContent("1 of 1 steps done");
    expect(container).not.toHaveTextContent(en.merchant360.setup.step.product);
  });
});

describe("SetupProgress honest empties", () => {
  it("an unreadable site type says setup is not tracked, never '0 of 0'", () => {
    const { container } = render(
      <SetupProgress setup={{ siteType: null, steps: [], done: 0, total: 0 }} locale="en" t={en} />,
    );
    expect(container).toHaveTextContent(en.merchant360.setup.layoutUnknown);
    expect(container.textContent).not.toMatch(/(^|\D)0(\D|$)/);
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("when every step is unknown it says none can be tracked, never '0 of 0'", () => {
    const setup: PlatformSetupProgress = {
      siteType: "store",
      done: 0,
      total: 0,
      steps: PARTIAL.steps.map((step) =>
        step.id === "theme"
          ? step
          : { id: step.id, state: "unknown" as const, reason: "read_failed" as const },
      ),
    };
    const { container } = render(<SetupProgress setup={setup} locale="en" t={en} />);
    expect(container).toHaveTextContent(en.merchant360.setup.noneTracked);
    expect(container.textContent).not.toMatch(/(^|\D)0(\D|$)/);
    const untracked = screen.getByRole("list", { name: en.merchant360.setup.notTrackedTitle });
    expect(within(untracked).getAllByRole("listitem")).toHaveLength(6);
  });
});
