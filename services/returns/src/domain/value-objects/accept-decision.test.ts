import { beforeEach, describe, expect, it } from "vitest";
import { AcceptDecision } from "./accept-decision";

const a = "0000000a-0000-4000-8000-00000000000a";
const b = "0000000b-0000-4000-8000-00000000000b";

describe("AcceptDecision", () => {
  beforeEach(() => expect.hasAssertions());

  it("canonicalizes and sorts intent while preserving explicit location identity", () => {
    const decision = AcceptDecision.create(
      "staff",
      new Date("2026-01-01T00:00:00.000Z"),
      [
        { orderItemRef: b.toUpperCase(), disposition: "discard", itemId: null },
        { orderItemRef: a.toUpperCase(), disposition: "restock", itemId: b.toUpperCase() },
      ],
      [],
    );
    expect(decision.intent).toEqual([
      { orderItemRef: a, disposition: "restock", itemId: b },
      { orderItemRef: b, disposition: "discard", itemId: null },
    ]);
    expect(
      decision.matches([
        { orderItemRef: a, disposition: "restock", itemId: b },
        { orderItemRef: b, disposition: "discard", itemId: null },
      ]),
    ).toBe(true);
    expect(
      decision.matches([
        { orderItemRef: a, disposition: "restock", itemId: null },
        { orderItemRef: b, disposition: "discard", itemId: null },
      ]),
    ).toBe(false);
    expect(decision.intentDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});
