import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import type { Fact, FactReason } from "@/lib/api/platform";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { UnavailableLabels } from "@/components/states/unavailable";
import { FactValue } from "./fact-value";

beforeEach(() => {
  expect.hasAssertions();
});

/** A standalone zero (Latin or Arabic-Indic) anywhere in the text. */
const STANDALONE_ZERO = /(^|[^0-9٠-٩])[0٠]([^0-9٠-٩]|$)/;

const REASONS: readonly FactReason[] = ["read_failed", "not_configured", "not_tracked"];

/** C7.5: each fact reason maps to exactly one shared label; not_tracked reads as "unknown". */
const REASON_LABEL: Record<FactReason, (labels: UnavailableLabels) => string> = {
  read_failed: (labels) => labels.readFailed,
  not_configured: (labels) => labels.notConfigured,
  not_tracked: (labels) => labels.unknown,
};

function renderFact<T>(
  fact: Fact<T>,
  empty?: string,
  labels: UnavailableLabels = en.states.unavailable,
) {
  return render(
    <FactValue
      fact={fact}
      labels={labels}
      render={(value) => <span data-testid="value">{String(value)}</span>}
      {...(empty === undefined ? {} : { empty })}
    />,
  );
}

describe("FactValue ok", () => {
  it("renders the value through the render prop", () => {
    const { getByTestId } = renderFact({ status: "ok", value: 42 });
    expect(getByTestId("value")).toHaveTextContent("42");
  });

  it("renders a real zero as the value (0 orders really is 0)", () => {
    const { getByTestId } = renderFact({ status: "ok", value: 0 });
    expect(getByTestId("value")).toHaveTextContent("0");
  });

  it("renders a real false through the render prop", () => {
    const { getByTestId } = renderFact({ status: "ok", value: false });
    expect(getByTestId("value")).toHaveTextContent("false");
  });

  it("renders the per-fact empty text for an ok null, never the render prop", () => {
    const { container, queryByTestId } = renderFact(
      { status: "ok", value: null as string | null },
      en.merchant360.fact.lastOrderAt.empty,
    );
    expect(container).toHaveTextContent("No orders yet");
    expect(queryByTestId("value")).toBeNull();
    expect(container.textContent).not.toMatch(STANDALONE_ZERO);
  });

  it("renders the empty text for an ok empty list", () => {
    const { container, queryByTestId } = renderFact(
      { status: "ok", value: [] as readonly string[] },
      en.merchant360.fact.enabledPaymentMethods.empty,
    );
    expect(container).toHaveTextContent("None enabled");
    expect(queryByTestId("value")).toBeNull();
  });

  it("falls back to the shared 'Unknown' label for an ok null with no empty text", () => {
    const { container } = renderFact({ status: "ok", value: null as string | null });
    expect(container).toHaveTextContent(en.states.unavailable.unknown);
  });
});

describe("FactValue unavailable", () => {
  it.each(REASONS)("renders the Not available label for %s and never 0", (reason) => {
    const { container, queryByTestId } = renderFact<number>({ status: "unavailable", reason });
    expect(container).toHaveTextContent(en.states.unavailable.label);
    expect(container.textContent).not.toMatch(STANDALONE_ZERO);
    expect(container.textContent).not.toBe("");
    expect(queryByTestId("value")).toBeNull();
  });

  it.each(
    REASONS.flatMap((reason) => [
      [reason, "en", en.states.unavailable] as const,
      [reason, "ar", ar.states.unavailable] as const,
    ]),
  )(
    "maps reason %s to its own label in %s (tooltip and screen-reader text)",
    (reason, _, labels) => {
      const expected = REASON_LABEL[reason](labels);
      const others = REASONS.filter((other) => other !== reason).map((other) =>
        REASON_LABEL[other](labels),
      );
      const { container } = renderFact<number>(
        { status: "unavailable", reason },
        undefined,
        labels,
      );
      expect(container).toHaveTextContent(labels.label);
      expect(container).toHaveTextContent(expected);
      expect(container.querySelector("[title]")).toHaveAttribute("title", expected);
      expect(container.querySelector(".sr-only")).toHaveTextContent(expected);
      for (const other of others) {
        expect(container).not.toHaveTextContent(other);
      }
    },
  );

  it("shows the read_failed reason and ignores the empty text (a failure is not 'no orders')", () => {
    const { container } = renderFact<string | null>(
      { status: "unavailable", reason: "read_failed" },
      en.merchant360.fact.lastOrderAt.empty,
    );
    expect(container).toHaveTextContent(en.states.unavailable.readFailed);
    expect(container).not.toHaveTextContent("No orders yet");
  });

  it("shows the not_configured reason", () => {
    const { container } = renderFact<readonly string[]>(
      { status: "unavailable", reason: "not_configured" },
      en.merchant360.fact.enabledPaymentMethods.empty,
    );
    expect(container).toHaveTextContent(en.states.unavailable.notConfigured);
    expect(container).not.toHaveTextContent("None enabled");
  });

  it("renders the Arabic labels and never an Arabic-Indic zero", () => {
    const { container } = renderFact<number>(
      { status: "unavailable", reason: "read_failed" },
      undefined,
      ar.states.unavailable,
    );
    expect(container).toHaveTextContent(ar.states.unavailable.label);
    expect(container).toHaveTextContent(ar.states.unavailable.readFailed);
    expect(container.textContent).not.toMatch(STANDALONE_ZERO);
  });
});
