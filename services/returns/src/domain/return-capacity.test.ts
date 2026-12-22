import { describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { ReturnAttempt, type ReturnAttemptKind, type ReturnAttemptOutcome } from "./return-attempt";
import {
  assessStockDecisionCapacity,
  canonicalRef,
  capacityClassOf,
  computeReturnCapacity,
  type CapacityOrder,
} from "./return-capacity";
import { attemptIdFor, ReturnRequest } from "./return-request";
import { RefundDecision } from "./value-objects/refund-decision";
import { ReturnApproval } from "./value-objects/return-approval";
import { ReturnDisposition } from "./value-objects/return-disposition";
import { ReturnItem } from "./value-objects/return-item";
import { ReturnReason } from "./value-objects/return-reason";
import { ReturnStatus, type ReturnStatusValue } from "./value-objects/return-status";

const LINE_A = "00000000-0000-4000-8000-0000000000a1";
const LINE_B = "00000000-0000-4000-8000-0000000000a2";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const rid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const ORDER: CapacityOrder = {
  lines: [
    { orderItemRef: LINE_A, productRef: "product-a", variantRef: "variant-a", quantity: 3 },
    { orderItemRef: LINE_B, productRef: "product-b", variantRef: null, quantity: 2 },
  ],
};

function ok<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid value");
  return result.value;
}

interface EntryOptions {
  readonly ref?: string;
  readonly product?: string;
  readonly quantity?: number;
  readonly variant?: string | null;
  readonly disposition?: string;
}

function entry(options: EntryOptions = {}): ReturnItem {
  const ref = options.ref ?? LINE_A;
  return ReturnItem.create(
    UniqueEntityId.from(ref),
    ref,
    ok(ProductRef.create(options.product ?? "product-a")),
    options.quantity ?? 1,
    ok(ReturnReason.create("defective")),
    options.disposition === undefined
      ? undefined
      : ok(ReturnDisposition.create(options.disposition)),
    options.variant,
  );
}

function attempt(
  index: number,
  id: string,
  kind: ReturnAttemptKind,
  outcome: ReturnAttemptOutcome,
): ReturnAttempt {
  return ReturnAttempt.create(UniqueEntityId.from(attemptIdFor(id, index)), kind, outcome, T0);
}

interface ReturnOptions {
  readonly status?: ReturnStatusValue;
  readonly items?: readonly ReturnItem[];
  readonly rejectedApproval?: boolean;
  readonly attempts?: readonly [ReturnAttemptKind, ReturnAttemptOutcome][];
  readonly refund?: boolean;
  readonly decision?: Record<string, unknown>;
}

function ret(n: number, options: ReturnOptions = {}): ReturnRequest {
  const id = rid(n);
  return ReturnRequest.reconstitute(
    UniqueEntityId.from(id),
    LINE_A.replace("a1", "f1"),
    options.items ?? [entry()],
    ReturnStatus.from(options.status ?? "requested"),
    1,
    {
      attempts: (options.attempts ?? []).map(([kind, outcome], index) =>
        attempt(index, id, kind, outcome),
      ),
      approval: options.rejectedApproval === true ? ReturnApproval.reject(T0) : undefined,
      refundDecision:
        options.refund === true ? ok(RefundDecision.create("refund", 100, "USD")) : undefined,
      decision: options.decision,
      createdAt: T0,
    },
  );
}

function line(capacity: ReturnType<typeof computeReturnCapacity>, ref: string) {
  const found = capacity.lines.find((l) => l.orderItemRef === ref);
  if (found === undefined) throw new Error(`no line ${ref}`);
  return found;
}

describe("capacityClassOf", () => {
  it("consumes every status that is not a rejection", () => {
    expect.hasAssertions();
    const consuming: ReturnStatusValue[] = [
      "requested",
      "approved",
      "rma_generated",
      "package_received",
      "inspection_completed",
      "items_accepted",
      "refund_requested",
      "replacement_requested",
      "repair_requested",
    ];
    for (const status of consuming)
      expect(capacityClassOf(ret(1, { status })), status).toBe("consumes");
  });

  it("releases rejected and items_rejected", () => {
    expect.hasAssertions();
    expect(capacityClassOf(ret(1, { status: "rejected", rejectedApproval: true }))).toBe(
      "releases",
    );
    expect(
      capacityClassOf(ret(1, { status: "items_rejected", attempts: [["accept", "failed"]] })),
    ).toBe("releases");
  });

  it("releases a closed return with affirmative rejection evidence (approval rejected, or a failed accept attempt) and no acceptance evidence", () => {
    expect.hasAssertions();
    expect(capacityClassOf(ret(1, { status: "closed", rejectedApproval: true }))).toBe("releases");
    expect(capacityClassOf(ret(1, { status: "closed", attempts: [["accept", "failed"]] }))).toBe(
      "releases",
    );
  });

  it("an accepted/resolved closed return WITHOUT rejection consumes normally (the ordinary lifecycle end)", () => {
    expect.hasAssertions();
    const walked = ret(1, {
      status: "closed",
      attempts: [
        ["approval", "succeeded"],
        ["accept", "succeeded"],
        ["resolution", "succeeded"],
      ],
      refund: true,
      items: [entry({ disposition: "restock" })],
    });
    expect(capacityClassOf(walked)).toBe("consumes");
    expect(capacityClassOf(ret(2, { status: "closed", attempts: [["accept", "succeeded"]] }))).toBe(
      "consumes",
    );
    expect(capacityClassOf(ret(3, { status: "closed", refund: true }))).toBe("consumes");
    expect(capacityClassOf(ret(4, { status: "closed", decision: { v: 1, accept: {} } }))).toBe(
      "consumes",
    );
  });

  it("a closed return with no evidence either way is unknown and consumes", () => {
    expect.hasAssertions();
    expect(capacityClassOf(ret(1, { status: "closed" }))).toBe("consumes");
  });

  it("only CONFLICTING rejection AND acceptance/resolution evidence is contradictory", () => {
    expect.hasAssertions();
    expect(
      capacityClassOf(
        ret(1, { status: "closed", rejectedApproval: true, attempts: [["accept", "succeeded"]] }),
      ),
    ).toBe("contradictory");
    expect(
      capacityClassOf(
        ret(2, {
          status: "closed",
          attempts: [
            ["accept", "failed"],
            ["resolution", "succeeded"],
          ],
        }),
      ),
    ).toBe("contradictory");
    expect(
      capacityClassOf(ret(3, { status: "closed", rejectedApproval: true, refund: true })),
    ).toBe("contradictory");
    expect(
      capacityClassOf(
        ret(4, { status: "closed", rejectedApproval: true, decision: { accept: {} } }),
      ),
    ).toBe("contradictory");
    expect(
      capacityClassOf(
        ret(5, {
          status: "closed",
          rejectedApproval: true,
          items: [entry({ disposition: "discard" })],
        }),
      ),
    ).toBe("contradictory");
    // a rejected/items_rejected status that also carries acceptance evidence
    expect(
      capacityClassOf(
        ret(6, { status: "rejected", rejectedApproval: true, attempts: [["accept", "succeeded"]] }),
      ),
    ).toBe("contradictory");
    expect(capacityClassOf(ret(7, { status: "items_rejected", refund: true }))).toBe(
      "contradictory",
    );
    expect(
      capacityClassOf(
        ret(8, { status: "closed", rejectedApproval: true, decision: { accept: {} } }),
      ),
    ).toBe("contradictory");
    // an opaque `reject` KEY in the stored decision is not affirmative evidence (T2a stores the decision verbatim and
    // never interprets it): a closed return carrying only that key is an unknown close and still consumes
    for (const decision of [{ reject: {} }, { reject: null }, { reject: { note: "x" } }]) {
      expect(
        capacityClassOf(ret(9, { status: "closed", decision })),
        JSON.stringify(decision),
      ).toBe("consumes");
    }
    // explicit rejection evidence (approval.approved === false, a failed accept attempt) still releases
    expect(capacityClassOf(ret(10, { status: "closed", rejectedApproval: true }))).toBe("releases");
    expect(capacityClassOf(ret(11, { status: "closed", attempts: [["accept", "failed"]] }))).toBe(
      "releases",
    );
  });
});

describe("canonicalRef", () => {
  it("lowercases a UUID-shaped ref and returns any other text unchanged (never cast to a uuid)", () => {
    expect.hasAssertions();
    expect(canonicalRef("0000000A-0000-4000-8000-0000000000F1")).toBe(
      "0000000a-0000-4000-8000-0000000000f1",
    );
    expect(canonicalRef("Order-Item-1")).toBe("Order-Item-1");
    expect(canonicalRef("0000000A00004000800000000000F1")).toBe("0000000A00004000800000000000F1");
  });
});

describe("computeReturnCapacity", () => {
  it("an order with no returns offers its full quantity on every line", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, []);
    expect(capacity.orderBlocked).toBe(false);
    expect(capacity.reviewReasons).toEqual([]);
    expect(
      capacity.lines.map((l) => [l.orderItemRef, l.ordered, l.committed, l.available, l.blocked]),
    ).toEqual([
      [LINE_A, 3, 0, 3, false],
      [LINE_B, 2, 0, 2, false],
    ]);
  });

  it("counts every non-rejected status, so a regular accepted → resolved → closed return keeps consuming", () => {
    expect.hasAssertions();
    const returns = [
      ret(1, { status: "requested", items: [entry({ quantity: 1 })] }),
      ret(2, {
        status: "closed",
        attempts: [
          ["accept", "succeeded"],
          ["resolution", "succeeded"],
        ],
        refund: true,
        items: [entry({ quantity: 1 })],
      }),
    ];
    const capacity = computeReturnCapacity(ORDER, returns);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 2, available: 1, blocked: false });
    expect(capacity.reviewReasons).toEqual([]);
  });

  it("rejected, items_rejected and closed-with-rejection release their units", () => {
    expect.hasAssertions();
    const returns = [
      ret(1, { status: "rejected", rejectedApproval: true, items: [entry({ quantity: 3 })] }),
      ret(2, {
        status: "items_rejected",
        attempts: [["accept", "failed"]],
        items: [entry({ quantity: 3 })],
      }),
      ret(3, { status: "closed", rejectedApproval: true, items: [entry({ quantity: 3 })] }),
    ];
    expect(line(computeReturnCapacity(ORDER, returns), LINE_A)).toMatchObject({
      committed: 0,
      available: 3,
    });
  });

  it("a closed return with no evidence consumes (unknown closure)", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, [
      ret(1, { status: "closed", items: [entry({ quantity: 2 })] }),
    ]);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 2, available: 1, blocked: false });
  });

  it("a contradictory close consumes AND blocks every line it touches with CONTRADICTORY_STATUS", () => {
    expect.hasAssertions();
    const contradictory = ret(1, {
      status: "closed",
      rejectedApproval: true,
      attempts: [["accept", "succeeded"]],
      items: [entry({ quantity: 1 })],
    });
    const capacity = computeReturnCapacity(ORDER, [contradictory]);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 1, available: 0, blocked: true });
    expect(line(capacity, LINE_B)).toMatchObject({ available: 2, blocked: false });
    expect(capacity.reviewReasons).toContainEqual({
      code: "CONTRADICTORY_STATUS",
      returnId: rid(1),
      orderItemRef: LINE_A,
    });
    expect(capacity.orderBlocked).toBe(false);
  });

  it("counts duplicate historical entries of one line, in one return or across returns", () => {
    expect.hasAssertions();
    const returns = [
      ret(1, { items: [entry({ quantity: 1 }), entry({ quantity: 1 })] }),
      ret(2, { items: [entry({ quantity: 1 })] }),
    ];
    const capacity = computeReturnCapacity(ORDER, returns);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 3, available: 0, blocked: false });
    expect(capacity.reviewReasons).toEqual([]);
  });

  it("duplicate entries that alone exceed the ordered quantity block the line (DUPLICATE_ENTRY_OVERCOMMIT) and overcommit it", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ quantity: 2 }), entry({ quantity: 2 })] }),
    ]);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 4, available: 0, blocked: true });
    const codes = capacity.reviewReasons.map((r) => r.code);
    expect(codes).toContain("DUPLICATE_ENTRY_OVERCOMMIT");
    expect(codes).toContain("OVERCOMMITTED");
  });

  it("a product mismatch blocks that line only", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ product: "someone-else" })] }),
    ]);
    expect(line(capacity, LINE_A)).toMatchObject({ blocked: true, available: 0 });
    expect(line(capacity, LINE_B).blocked).toBe(false);
    expect(capacity.reviewReasons).toContainEqual({
      code: "PRODUCT_MISMATCH",
      returnId: rid(1),
      orderItemRef: LINE_A,
    });
  });

  it("a stored variant that conflicts with the order line blocks it; a missing legacy variant never does", () => {
    expect.hasAssertions();
    const conflict = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ variant: "variant-other" })] }),
    ]);
    expect(line(conflict, LINE_A).blocked).toBe(true);
    expect(conflict.reviewReasons.map((r) => r.code)).toContain("VARIANT_MISMATCH");
    const against = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ ref: LINE_B, product: "product-b", variant: "variant-x" })] }),
    ]);
    expect(line(against, LINE_B).blocked).toBe(true);
    const legacy = computeReturnCapacity(ORDER, [ret(1, { items: [entry({ variant: null })] })]);
    expect(line(legacy, LINE_A)).toMatchObject({ blocked: false, committed: 1 });
    const same = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ variant: "variant-a" })] }),
    ]);
    expect(line(same, LINE_A).blocked).toBe(false);
  });

  it("bad quantities (0, -1, 1.5, > MAX_SAFE_INTEGER, NaN) block the line and are never summed", () => {
    expect.hasAssertions();
    for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN]) {
      const capacity = computeReturnCapacity(ORDER, [ret(1, { items: [entry({ quantity })] })]);
      expect(line(capacity, LINE_A), String(quantity)).toMatchObject({
        blocked: true,
        available: 0,
        committed: 0,
      });
      expect(capacity.reviewReasons).toContainEqual({
        code: "BAD_QUANTITY",
        returnId: rid(1),
        orderItemRef: LINE_A,
      });
    }
  });

  it("canonicalizes an uppercase-UUID alias of a line and counts it", () => {
    expect.hasAssertions();
    const upper = LINE_A.toUpperCase();
    const capacity = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ ref: upper, quantity: 2 })] }),
    ]);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 2, available: 1, blocked: false });
    // and an order line whose own ref arrives in capitals is keyed canonically
    const upperOrder: CapacityOrder = {
      lines: [
        {
          orderItemRef: LINE_A.toUpperCase(),
          productRef: "product-a",
          variantRef: null,
          quantity: 3,
        },
      ],
    };
    expect(computeReturnCapacity(upperOrder, [ret(1)]).lines[0]).toMatchObject({
      orderItemRef: LINE_A,
      committed: 1,
    });
  });

  it("an overcommitted legacy line is blocked (OVERCOMMITTED, once per claimant) with nothing left to return", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ quantity: 2 })] }),
      ret(2, { items: [entry({ quantity: 2 })] }),
    ]);
    expect(line(capacity, LINE_A)).toMatchObject({ committed: 4, available: 0, blocked: true });
    expect(
      capacity.reviewReasons
        .filter((r) => r.code === "OVERCOMMITTED")
        .map((r) => r.returnId)
        .sort(),
    ).toEqual([rid(1), rid(2)]);
  });

  it("an unattributable ref (unknown uuid or free text) blocks the ORDER, not the computation; the read still lists the lines", () => {
    expect.hasAssertions();
    const unknown = computeReturnCapacity(ORDER, [
      ret(1, { items: [entry({ ref: "00000000-0000-4000-8000-0000000000ee" })] }),
    ]);
    expect(unknown.orderBlocked).toBe(true);
    expect(unknown.lines).toHaveLength(2);
    expect(unknown.lines.every((l) => l.blocked && l.available === 0)).toBe(true);
    expect(unknown.reviewReasons).toContainEqual({
      code: "UNKNOWN_LINE",
      returnId: rid(1),
      orderItemRef: "00000000-0000-4000-8000-0000000000ee",
    });
    const text = computeReturnCapacity(ORDER, [
      ret(2, { items: [entry({ ref: "order-item-1" })] }),
    ]);
    expect(text.orderBlocked).toBe(true);
    expect(text.reviewReasons[0]?.code).toBe("MALFORMED_REF");
  });

  it("an unreadable stored row blocks the order and is named, never silently omitted from capacity", () => {
    expect.hasAssertions();
    const capacity = computeReturnCapacity(ORDER, [], {
      unreadable: [{ returnId: rid(9), orderRef: "whatever" }],
    });
    expect(capacity.orderBlocked).toBe(true);
    expect(capacity.reviewReasons).toEqual([{ code: "MALFORMED_ROW", returnId: rid(9) }]);
    expect(capacity.lines.every((l) => l.blocked)).toBe(true);
    // excluded by id like any other return
    const excluded = computeReturnCapacity(ORDER, [], {
      unreadable: [{ returnId: rid(9), orderRef: "x" }],
      excludeReturnId: rid(9).toUpperCase(),
    });
    expect(excluded.orderBlocked).toBe(false);
  });

  it("excludeReturnId excludes exactly that return (case-insensitively); a duplicated return object counts once", () => {
    expect.hasAssertions();
    const a = ret(1, { items: [entry({ quantity: 2 })] });
    const b = ret(2, { items: [entry({ quantity: 1 })] });
    expect(
      line(computeReturnCapacity(ORDER, [a, b], { excludeReturnId: rid(1) }), LINE_A),
    ).toMatchObject({
      committed: 1,
      available: 2,
    });
    expect(
      line(computeReturnCapacity(ORDER, [a, b], { excludeReturnId: rid(1).toUpperCase() }), LINE_A)
        .committed,
    ).toBe(1);
    expect(line(computeReturnCapacity(ORDER, [a, a, b]), LINE_A).committed).toBe(3);
  });

  it("a malformed entry inside a RELEASING return is ignored (it claims nothing)", () => {
    expect.hasAssertions();
    const released = ret(1, {
      status: "rejected",
      rejectedApproval: true,
      items: [entry({ ref: "garbage", quantity: 0 })],
    });
    const capacity = computeReturnCapacity(ORDER, [released]);
    expect(capacity.orderBlocked).toBe(false);
    expect(capacity.reviewReasons).toEqual([]);
  });
});

describe("assessStockDecisionCapacity (self-inclusive mode for a new stock decision)", () => {
  it("counts the target itself exactly once: ordered 3, another return holds 2, target holds 2 is overcommitted — a self-excluded 'blocked' test would pass it", () => {
    expect.hasAssertions();
    const other = ret(1, { items: [entry({ quantity: 2 })] });
    const target = ret(2, { status: "inspection_completed", items: [entry({ quantity: 2 })] });
    // the naive check: exclude self, look only at `blocked`
    expect(
      line(computeReturnCapacity(ORDER, [other, target], { excludeReturnId: rid(2) }), LINE_A)
        .blocked,
    ).toBe(false);
    const assessment = assessStockDecisionCapacity(ORDER, [other, target], rid(2));
    expect(assessment.allowed).toBe(false);
    expect(line(assessment.capacity, LINE_A)).toMatchObject({ committed: 4, blocked: true });
    expect(assessment.reasons.map((r) => r.code)).toContain("OVERCOMMITTED");
  });

  it("allows a target whose units fit alongside the others and ignores unrelated blocked lines", () => {
    expect.hasAssertions();
    const other = ret(1, { items: [entry({ quantity: 1 })] });
    const target = ret(2, { status: "inspection_completed", items: [entry({ quantity: 2 })] });
    const assessment = assessStockDecisionCapacity(ORDER, [other, target], rid(2));
    expect(assessment).toMatchObject({ allowed: true, reasons: [] });
    expect(line(assessment.capacity, LINE_A)).toMatchObject({
      committed: 3,
      available: 0,
      blocked: false,
    });

    // another return's malformed entry on a line the target does NOT touch does not refuse the decision
    const elsewhere = ret(3, { items: [entry({ ref: LINE_B, product: "wrong", quantity: 1 })] });
    const separate = ret(4, { status: "inspection_completed", items: [entry({ quantity: 1 })] });
    expect(assessStockDecisionCapacity(ORDER, [elsewhere, separate], rid(4)).allowed).toBe(true);
  });

  it("refuses on a block on a touched line, an order-wide block and an unreadable row", () => {
    expect.hasAssertions();
    const target = ret(2, { status: "inspection_completed", items: [entry({ quantity: 1 })] });
    const touched = ret(3, { items: [entry({ product: "wrong" })] });
    expect(assessStockDecisionCapacity(ORDER, [touched, target], rid(2)).allowed).toBe(false);
    const orderWide = ret(4, { items: [entry({ ref: "free-text" })] });
    const wide = assessStockDecisionCapacity(ORDER, [orderWide, target], rid(2));
    expect(wide.allowed).toBe(false);
    expect(wide.reasons.map((r) => r.code)).toContain("MALFORMED_REF");
    const unreadable = assessStockDecisionCapacity(ORDER, [target], rid(2), {
      unreadable: [{ returnId: rid(8), orderRef: "x" }],
    });
    expect(unreadable.allowed).toBe(false);
    expect(unreadable.reasons).toContainEqual({ code: "MALFORMED_ROW", returnId: rid(8) });
  });

  it("refuses an invalid target line (unknown ref, product mismatch) even when the rest of the order is clean", () => {
    expect.hasAssertions();
    const unknownLine = ret(2, {
      status: "inspection_completed",
      items: [entry({ ref: "00000000-0000-4000-8000-0000000000ee" })],
    });
    expect(assessStockDecisionCapacity(ORDER, [unknownLine], rid(2)).allowed).toBe(false);
    const mismatch = ret(3, {
      status: "inspection_completed",
      items: [entry({ product: "wrong" })],
    });
    expect(assessStockDecisionCapacity(ORDER, [mismatch], rid(3)).allowed).toBe(false);
  });

  it("refuses when the target is missing, contradictory or not consuming, and counts a duplicated target once", () => {
    expect.hasAssertions();
    const target = ret(2, { status: "inspection_completed", items: [entry({ quantity: 3 })] });
    expect(assessStockDecisionCapacity(ORDER, [target], rid(77)).reasons).toEqual([
      { code: "TARGET_MISSING", returnId: rid(77) },
    ]);
    const duplicated = assessStockDecisionCapacity(ORDER, [target, target], rid(2));
    expect(duplicated.allowed).toBe(true);
    expect(line(duplicated.capacity, LINE_A).committed).toBe(3);
    const contradictory = ret(5, {
      status: "closed",
      rejectedApproval: true,
      attempts: [["accept", "succeeded"]],
    });
    expect(assessStockDecisionCapacity(ORDER, [contradictory], rid(5)).allowed).toBe(false);
    const released = ret(6, { status: "rejected", rejectedApproval: true });
    const releasedAssessment = assessStockDecisionCapacity(ORDER, [released], rid(6));
    expect(releasedAssessment.allowed).toBe(false);
    expect(releasedAssessment.reasons.length).toBeGreaterThan(0);
  });
});
