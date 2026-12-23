import { describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { ReturnAttempt } from "./return-attempt";
import { attemptIdFor, orderAttemptsForReload, ReturnRequest } from "./return-request";
import { ReturnStatus } from "./value-objects/return-status";
import { ReturnItem } from "./value-objects/return-item";
import { ReturnReason } from "./value-objects/return-reason";

const RETURN_ID = "00000000-0000-4000-8000-000000000001";
const SAME_INSTANT = new Date("2026-12-01T10:00:00.000Z");

function attempt(index: number, at: Date = SAME_INSTANT): ReturnAttempt {
  return ReturnAttempt.create(
    UniqueEntityId.from(attemptIdFor(RETURN_ID, index)),
    "approval",
    "succeeded",
    at,
    `ref-${index}`,
  );
}

/** A deterministic non-identity permutation (rotate by two). */
function shuffled<T>(items: readonly T[]): T[] {
  return [...items.slice(2), ...items.slice(0, 2)];
}

function item(): ReturnItem {
  const productRef = ProductRef.create("product-1");
  const reason = ReturnReason.create("defective");
  if (!productRef.ok || !reason.ok) throw new Error("invalid fixture");
  return ReturnItem.create(
    UniqueEntityId.from("00000000-0000-4000-8000-0000000000a1"),
    "00000000-0000-4000-8000-0000000000a1",
    productRef.value,
    1,
    reason.value,
  );
}

describe("attemptIdFor", () => {
  it("is the deterministic RFC-4122 v5-shaped id recordAttempt derives from the log length", () => {
    expect.hasAssertions();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), "order", [item()]);
    rr.approve("evt-1", SAME_INSTANT);
    rr.generateRma("RMA-1", "evt-2", SAME_INSTANT);
    expect(rr.attempts.map((a) => a.id.toString())).toEqual([
      attemptIdFor(RETURN_ID, 0),
      attemptIdFor(RETURN_ID, 1),
    ]);
    expect(attemptIdFor(RETURN_ID, 0)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(attemptIdFor(RETURN_ID, 0)).not.toBe(attemptIdFor(RETURN_ID, 1));
    expect(attemptIdFor("00000000-0000-4000-8000-000000000002", 0)).not.toBe(
      attemptIdFor(RETURN_ID, 0),
    );
  });
});

describe("orderAttemptsForReload", () => {
  it("restores insertion order for EQUAL timestamps from the recovered sequence, whatever the row order", () => {
    expect.hasAssertions();
    const inserted = [0, 1, 2, 3, 4].map((i) => attempt(i));
    const expected = inserted.map((a) => a.id.toString());
    for (const rows of [
      [...inserted].reverse(),
      shuffled(inserted),
      [4, 0, 3, 1, 2].map((i) => inserted[i] as ReturnAttempt),
    ]) {
      expect(orderAttemptsForReload(RETURN_ID, rows).map((a) => a.id.toString())).toEqual(expected);
    }
  });

  it("orders by occurredAt first, then by sequence within one instant", () => {
    expect.hasAssertions();
    const early = new Date("2026-12-01T09:00:00.000Z");
    const rows = [
      attempt(2, SAME_INSTANT),
      attempt(0, early),
      attempt(1, SAME_INSTANT),
      attempt(3, SAME_INSTANT),
    ];
    expect(orderAttemptsForReload(RETURN_ID, rows).map((a) => a.reference)).toEqual([
      "ref-0",
      "ref-1",
      "ref-2",
      "ref-3",
    ]);
  });

  it("falls back to the id for legacy entries whose id is not derived, after the known sequence, deterministically", () => {
    expect.hasAssertions();
    const legacyB = ReturnAttempt.create(
      UniqueEntityId.from("b-legacy"),
      "rma",
      "succeeded",
      SAME_INSTANT,
    );
    const legacyA = ReturnAttempt.create(
      UniqueEntityId.from("a-legacy"),
      "rma",
      "succeeded",
      SAME_INSTANT,
    );
    const known = attempt(0);
    const a = orderAttemptsForReload(RETURN_ID, [legacyB, known, legacyA]).map((x) =>
      x.id.toString(),
    );
    const b = orderAttemptsForReload(RETURN_ID, [legacyA, legacyB, known]).map((x) =>
      x.id.toString(),
    );
    expect(a).toEqual(b);
    expect(a).toEqual([attemptIdFor(RETURN_ID, 0), "a-legacy", "b-legacy"]);
  });

  it("does not mutate or rewrite its input", () => {
    expect.hasAssertions();
    const rows = [attempt(1), attempt(0)];
    const before = rows.map((a) => a.id.toString());
    orderAttemptsForReload(RETURN_ID, rows);
    expect(rows.map((a) => a.id.toString())).toEqual(before);
  });
});

describe("ReturnRequest.reconstitute attempt log", () => {
  it("sorts shuffled equal-timestamp rows and the next recorded attempt continues the sequence without an id collision", () => {
    expect.hasAssertions();
    const inserted = [0, 1, 2].map((i) => attempt(i));
    const rr = ReturnRequest.reconstitute(
      UniqueEntityId.from(RETURN_ID),
      "order",
      [item()],
      ReturnStatus.from("approved"),
      1,
      {
        attempts: [
          inserted[2] as ReturnAttempt,
          inserted[0] as ReturnAttempt,
          inserted[1] as ReturnAttempt,
        ],
      },
    );
    expect(rr.attempts.map((a) => a.reference)).toEqual(["ref-0", "ref-1", "ref-2"]);

    rr.generateRma("RMA-9", "evt-9", SAME_INSTANT);
    const ids = rr.attempts.map((a) => a.id.toString());
    expect(ids[3]).toBe(attemptIdFor(RETURN_ID, 3));
    expect(new Set(ids).size).toBe(4);
    expect(rr.attempts.map((a) => a.reference)).toEqual(["ref-0", "ref-1", "ref-2", "RMA-9"]);
  });
});
