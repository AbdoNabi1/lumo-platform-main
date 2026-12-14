import { describe, expect, it } from "vitest";
import { newApiOrder, oldApiOrder, untouchedFacts } from "@/lib/fulfillment/test-fixtures";
import { partialMode } from "./partial-mode";

describe("partialMode — decided only from what the server sent", () => {
  it("an old API (neither capability nor facts) is unsupported — never zero remaining, never all lines free", () => {
    expect(partialMode(oldApiOrder())).toBe("unsupported");
  });

  it("the capability without the facts, or the facts without the capability, is still unsupported", () => {
    expect(partialMode({ supportsPartialFulfillment: true })).toBe("unsupported");
    expect(partialMode({ fulfillment: untouchedFacts() })).toBe("unsupported");
  });

  it("the new API with the flag off is whole-order-only; with it on, partial", () => {
    expect(partialMode(newApiOrder({ partial: false }))).toBe("whole-order-only");
    expect(partialMode(newApiOrder({ partial: true }))).toBe("partial");
  });
});
