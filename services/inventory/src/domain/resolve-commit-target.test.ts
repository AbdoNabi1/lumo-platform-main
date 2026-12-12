import { beforeEach, describe, expect, it } from "vitest";
import { resolveCommitTarget, type CommitRowFacts } from "./resolve-commit-target";

beforeEach(() => {
  expect.hasAssertions();
});

const P = "00000000-0000-4000-8000-000000000001";
const VA = "00000000-0000-4000-8000-000000000011";
const VB = "00000000-0000-4000-8000-000000000012";
const W1 = "00000000-0000-4000-8000-000000000101";
const W2 = "00000000-0000-4000-8000-000000000102";

function facts(
  itemId: string,
  warehouseId: string,
  variantRef: string | null,
  state: "reserved" | "committed" | "none" = "reserved",
): CommitRowFacts {
  return {
    itemId,
    warehouseId,
    variantRef,
    reservation: state === "reserved" ? { id: `res-${itemId}`, quantity: 5 } : null,
    committedHere: state === "committed",
  };
}

const target = (resolution: ReturnType<typeof resolveCommitTarget>) =>
  resolution.kind === "target" ? resolution.row.itemId : resolution.reason;

describe("resolveCommitTarget — variant line", () => {
  it("picks the exact variant row", () => {
    const rows = [facts("a", W1, VA), facts("b", W1, VB)];
    expect(target(resolveCommitTarget({ productId: P, variantId: VB }, rows, undefined))).toBe("b");
  });

  it("falls back to the sole legacy row at the warehouse", () => {
    const rows = [facts("legacy", W1, null)];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe(
      "legacy",
    );
  });

  it("does not use a legacy row beside other rows (resolveStockRow refuses it)", () => {
    const rows = [facts("legacy", W1, null), facts("b", W1, VB)];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe(
      "not_reserved",
    );
  });

  it("never falls through from an exact row without this order's reservation to a shadowed legacy reservation", () => {
    const rows = [facts("exact", W1, VA, "none"), facts("legacy", W1, null, "reserved")];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe(
      "not_reserved",
    );
  });

  it("a row already committed for this fulfilment still qualifies (consumed replay)", () => {
    const rows = [facts("a", W1, VA, "committed")];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe("a");
  });

  it("two qualifying warehouses are ambiguous, never multiplied", () => {
    const rows = [facts("a1", W1, VA), facts("a2", W2, VA)];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe(
      "ambiguous_variant",
    );
  });

  it("one qualifying warehouse among several rows is the target", () => {
    const rows = [facts("a1", W1, VA, "none"), facts("a2", W2, VA)];
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, rows, undefined))).toBe(
      "a2",
    );
  });

  it("no rows at all is not_reserved", () => {
    expect(target(resolveCommitTarget({ productId: P, variantId: VA }, [], undefined))).toBe(
      "not_reserved",
    );
  });
});

describe("resolveCommitTarget — variant-less line", () => {
  const only = [{ productId: P, variantId: VA }];

  it("one candidate and exactly one order identity for the product → target", () => {
    expect(target(resolveCommitTarget({ productId: P }, [facts("a", W1, VA)], only))).toBe("a");
  });

  it("an old order line with no variant identity is accepted for a single row", () => {
    const identities = [{ productId: P, variantId: null }];
    expect(target(resolveCommitTarget({ productId: P }, [facts("a", W1, VA)], identities))).toBe(
      "a",
    );
  });

  it("untracked sibling: the order has variants A and B but only A is reserved → ambiguous", () => {
    const identities = [
      { productId: P, variantId: VA },
      { productId: P, variantId: VB },
    ];
    expect(target(resolveCommitTarget({ productId: P }, [facts("a", W1, VA)], identities))).toBe(
      "ambiguous_variant",
    );
  });

  it("a product absent from the identities is ambiguous", () => {
    const identities = [{ productId: "other", variantId: null }];
    expect(target(resolveCommitTarget({ productId: P }, [facts("a", W1, VA)], identities))).toBe(
      "ambiguous_variant",
    );
  });

  it("the sole identity naming a different variant than the row is ambiguous", () => {
    expect(target(resolveCommitTarget({ productId: P }, [facts("b", W1, VB)], only))).toBe(
      "ambiguous_variant",
    );
  });

  it("two qualifying rows are ambiguous", () => {
    const rows = [facts("a", W1, VA), facts("b", W1, VB)];
    expect(target(resolveCommitTarget({ productId: P }, rows, only))).toBe("ambiguous_variant");
  });

  it("no qualifying row is not_reserved (rows without this order's reservation do not qualify)", () => {
    expect(target(resolveCommitTarget({ productId: P }, [facts("a", W1, VA, "none")], only))).toBe(
      "not_reserved",
    );
  });

  it("a legacy row is a candidate like any other", () => {
    expect(target(resolveCommitTarget({ productId: P }, [facts("legacy", W1, null)], only))).toBe(
      "legacy",
    );
  });
});
