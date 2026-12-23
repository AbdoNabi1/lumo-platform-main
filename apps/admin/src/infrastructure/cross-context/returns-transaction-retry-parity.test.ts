import { describe, expect, it } from "vitest";
import { ConcurrencyError } from "@platform/utils";
import { isRetryableTransactionError as inventoryVerdict } from "@platform/inventory";
import { isRetryableTransactionError as returnsVerdict } from "@platform/returns";

/** Returns keeps its own copy of Inventory's retry classifier (it may not import a sibling service); pin them together. */
describe("returns/inventory transaction-retry parity", () => {
  it("gives the same verdict for every failure shape either context meets", () => {
    expect.hasAssertions();
    const prisma = (code: string, meta?: Record<string, unknown>, message = "failed") =>
      Object.assign(new Error(message), { code, ...(meta !== undefined ? { meta } : {}) });
    const samples: unknown[] = [
      new ConcurrencyError("v"),
      prisma("P2034"),
      prisma("55P03"),
      prisma("40P01"),
      prisma("40001"),
      prisma("P2010", { code: "55P03" }),
      prisma("P2010", { code: "40001" }),
      prisma("P2010", { code: "23514" }, "violates check constraint"),
      prisma("P2010", { code: "57014" }, "statement timeout"),
      prisma("P2002", undefined, "Unique constraint failed"),
      prisma("P2028", undefined, "Transaction API error"),
      new Error("canceling statement due to lock timeout"),
      new Error("deadlock detected"),
      new Error("could not serialize access due to concurrent update"),
      new Error("wrapper", { cause: prisma("P2010", { code: "55P03" }) }),
      new Error("boom"),
      "55P03",
      null,
      undefined,
    ];
    for (const sample of samples) {
      expect(returnsVerdict(sample), String(sample)).toBe(inventoryVerdict(sample));
    }
  });
});
