import { beforeEach, describe, expect, it } from "vitest";
import { BusinessRuleError, ProductRef, UniqueEntityId } from "@platform/domain";
import { ValidationError } from "@platform/utils";
import { ReturnRefusalError } from "./errors";
import { ReturnAttempt } from "./return-attempt";
import { ReturnInspection } from "./return-inspection";
import { ReturnRequest } from "./return-request";
import { RefundDecision } from "./value-objects/refund-decision";
import { ReturnDisposition } from "./value-objects/return-disposition";
import { AcceptDecision } from "./value-objects/accept-decision";
import { ReturnItem } from "./value-objects/return-item";
import { ReturnReason } from "./value-objects/return-reason";
import { ReturnReceipt } from "./value-objects/return-receipt";
import { ReturnStatus, type ReturnStatusValue } from "./value-objects/return-status";

// LETTERED uuids on purpose: an uppercase spelling of an all-digit uuid is the same string, which would make every
// case-insensitivity case in this file vacuous (asserted by the first test).
const RETURN_ID = "0000000a-0000-4000-8000-00000000000a";
const ORDER = "0000000b-0000-4000-8000-00000000000b";
const LINE_A = "0000000c-0000-4000-8000-00000000000c";
const LINE_B = "0000000d-0000-4000-8000-00000000000d";
const PRODUCT = "0000000e-0000-4000-8000-00000000000e";
const STAFF = "0000000f-0000-4000-8000-0000000000a1";
const STAFF_2 = "0000000f-0000-4000-8000-0000000000a2";

const T0 = new Date("2026-07-12T10:00:00.000Z");
const T1 = new Date("2026-07-12T11:00:00.000Z");
const T2 = new Date("2026-07-12T12:00:00.000Z");
const T3 = new Date("2026-07-12T13:00:00.000Z");

function productRef(value: string) {
  const result = ProductRef.create(value);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function item(orderItemRef: string, quantity = 2): ReturnItem {
  const reason = ReturnReason.create("defective");
  if (!reason.ok) throw new Error("invalid fixture");
  return ReturnItem.create(
    UniqueEntityId.from(orderItemRef),
    orderItemRef,
    productRef(PRODUCT),
    quantity,
    reason.value,
  );
}

function disposition(value: string): ReturnDisposition {
  const result = ReturnDisposition.create(value);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function twoLines(): ReturnItem[] {
  return [item(LINE_A, 2), item(LINE_B, 3)];
}

function returnRequest(items: readonly ReturnItem[] = twoLines()): ReturnRequest {
  return ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, items);
}

function atRmaGenerated(items?: readonly ReturnItem[]): ReturnRequest {
  const rr = returnRequest(items);
  rr.approve("evt-1", T0);
  rr.generateRma("RMA-1", "evt-2", T0);
  return rr;
}

function atPackageReceived(items?: readonly ReturnItem[]): ReturnRequest {
  const rr = atRmaGenerated(items);
  rr.markReceived({ actorId: STAFF }, "evt-3", T1);
  rr.pullDomainEvents();
  return rr;
}

function inspect(
  rr: ReturnRequest,
  itemRef: string,
  passed: boolean,
  confirmedQuantity: number,
  actorId = STAFF,
  note?: string,
  at = T2,
) {
  return rr.recordInspection(
    { itemRef, passed, confirmedQuantity, actorId, ...(note === undefined ? {} : { note }) },
    `evt-i-${itemRef.slice(-1)}-${passed ? "p" : "f"}`,
    at,
  );
}

function atInspectionCompleted(passedA = true, passedB = true): ReturnRequest {
  const rr = atPackageReceived();
  inspect(rr, LINE_A, passedA, 2);
  inspect(rr, LINE_B, passedB, 3);
  rr.pullDomainEvents();
  return rr;
}

/** A pre-wave aggregate: stored status/inspections exactly as the old code wrote them (no actor, no quantity). */
function legacy(
  status: ReturnStatusValue,
  extra: {
    readonly inspections?: readonly ReturnInspection[];
    readonly receipt?: ReturnReceipt;
  } = {},
): ReturnRequest {
  return ReturnRequest.reconstitute(
    UniqueEntityId.from(RETURN_ID),
    ORDER,
    twoLines(),
    ReturnStatus.from(status),
    7,
    { ...extra },
  );
}

function legacyInspection(itemRef: string, passed: boolean, note?: string): ReturnInspection {
  return ReturnInspection.create(
    UniqueEntityId.from(`00000000-0000-4000-8000-0000000002${itemRef.slice(-2)}`),
    itemRef,
    passed,
    T0,
    note,
  );
}

function legacyReceipt(): ReturnReceipt {
  const made = ReturnReceipt.legacyStaff({
    actorId: STAFF,
    at: T0,
    source: "warehouse-1",
    callbackId: "cb-1",
  });
  if (!made.ok) throw new Error("invalid fixture");
  return made.value;
}

/** The reference format of every callback attempt written since T2b, spelled independently of the production helper. */
function newReference(source: string, callbackId: string): string {
  return "legacy_staff_v2|" + JSON.stringify([source, callbackId]).replaceAll(":", "\\u003a");
}

function manualReceiptAt(at: Date): ReturnReceipt {
  const made = ReturnReceipt.manual({ actorId: STAFF, at });
  if (!made.ok) throw new Error("invalid fixture");
  return made.value;
}

function thrown(work: () => unknown): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

function refusal(work: () => unknown): ReturnRefusalError {
  const error = thrown(work);
  if (!(error instanceof ReturnRefusalError)) throw new Error(`not a refusal: ${String(error)}`);
  return error;
}

describe("ReturnRequest", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("uses fixture references whose uppercase spelling really differs (otherwise every case-insensitivity case proves nothing)", () => {
    for (const ref of [LINE_A, LINE_B, RETURN_ID]) {
      expect(ref.toUpperCase(), ref).not.toBe(ref);
      expect(ref.toLowerCase(), ref).toBe(ref);
    }
  });

  it("starts at requested and raises no events until the first transition", () => {
    const rr = returnRequest();
    expect(rr.status.value).toBe("requested");
    expect(rr.pullDomainEvents()).toHaveLength(0);

    rr.approve("evt-1", T0);
    expect(rr.status.value).toBe("approved");
    const events = rr.pullDomainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe("return.transitioned");
  });

  it("walks the full lifecycle with manual receipt evidence, full inspection, a strict accept and a refund", () => {
    const rr = atRmaGenerated();
    expect(rr.rmaNumber).toBe("RMA-1");
    rr.pullDomainEvents();

    expect(rr.markReceived({ actorId: STAFF, note: "box intact" }, "evt-3", T1)).toBe("recorded");
    expect(rr.status.value).toBe("package_received");
    expect(rr.receipt?.toStored()).toEqual({
      kind: "manual_receipt",
      actorId: STAFF,
      at: T1.toISOString(),
      note: "box intact",
    });
    const receiveAttempt = rr.attempts.at(-1);
    expect(receiveAttempt?.kind).toBe("receive");
    expect(receiveAttempt?.reference).toBe(`manual:${RETURN_ID}`);
    expect(rr.pullDomainEvents()).toHaveLength(1);

    expect(inspect(rr, LINE_A, true, 2)).toEqual({ changed: true, completed: false });
    expect(rr.status.value).toBe("package_received");
    expect(inspect(rr, LINE_B, false, 3, STAFF_2, "scratched", T3)).toEqual({
      changed: true,
      completed: true,
    });
    expect(rr.status.value).toBe("inspection_completed");
    expect(rr.inspections).toHaveLength(2);
    const second = rr.inspections[1];
    expect(second?.actorId).toBe(STAFF_2);
    expect(second?.confirmedQuantity).toBe(3);
    expect(second?.occurredAt).toEqual(T3);

    rr.acceptItems(
      [
        { orderItemRef: LINE_A, disposition: disposition("restock") },
        { orderItemRef: LINE_B, disposition: disposition("discard") },
      ],
      "evt-5",
      T3,
      AcceptDecision.create(
        STAFF,
        T3,
        [
          { orderItemRef: LINE_A, disposition: "restock", itemId: null },
          { orderItemRef: LINE_B, disposition: "discard", itemId: null },
        ],
        [
          {
            orderItemRef: LINE_A,
            disposition: "restock",
            requestedQuantity: 2,
            appliedQuantity: 2,
            outcome: "restocked",
            itemId: LINE_A,
            warehouseId: LINE_B,
          },
          {
            orderItemRef: LINE_B,
            disposition: "discard",
            requestedQuantity: 3,
            appliedQuantity: 0,
            outcome: "no_stock_effect",
            itemId: null,
            warehouseId: null,
          },
        ],
      ),
    );
    expect(rr.status.value).toBe("items_accepted");
    expect(rr.items[0]?.disposition?.value).toBe("restock");
    expect(rr.items[1]?.disposition?.value).toBe("discard");
    expect(rr.acceptDecision?.outcomes).toHaveLength(2);

    const decision = RefundDecision.create("refund", 1999, "USD");
    if (!decision.ok) throw new Error("invalid fixture");
    rr.decideResolution(decision.value, "evt-6", T3);
    expect(rr.status.value).toBe("refund_requested");
    rr.close("evt-7", T3);
    expect(rr.status.value).toBe("closed");
    expect(rr.receipt?.kind).toBe("manual_receipt");
    expect(rr.acceptDecision?.outcomes).toHaveLength(2);
    expect(rr.inspections).toHaveLength(2);
  });

  it("rejects an illegal transition (e.g. requested -> rma_generated directly, 409)", () => {
    const rr = returnRequest();
    expect(() => rr.transition("rma_generated", "evt-1", T0)).toThrow(BusinessRuleError);
  });

  it("rejects the return and closes it", () => {
    const rr = returnRequest();
    rr.reject("evt-1", T0, "outside_window");
    expect(rr.status.value).toBe("rejected");
    expect(rr.approval?.approved).toBe(false);
    rr.close("evt-2", T0);
    expect(rr.status.value).toBe("closed");
  });

  describe("markReceived", () => {
    it("records a manual receipt once and replays identical facts without an event, an attempt or a rewrite", () => {
      const rr = atRmaGenerated();
      expect(rr.markReceived({ actorId: STAFF, note: "n" }, "evt-3", T1)).toBe("recorded");
      rr.pullDomainEvents();
      const attempts = rr.attempts.length;

      expect(rr.markReceived({ actorId: STAFF_2, note: " n " }, "evt-9", T3)).toBe("replayed");
      expect(rr.attempts).toHaveLength(attempts);
      expect(rr.pullDomainEvents()).toHaveLength(0);
      expect(rr.receipt?.actorId).toBe(STAFF);
      expect(rr.receipt?.at).toEqual(T1);
    });

    it("replays in every later status that holds the evidence, and conflicts on a changed note", () => {
      const rr = atInspectionCompleted();
      expect(rr.markReceived({ actorId: STAFF }, "evt-9", T3)).toBe("replayed");
      expect(() => rr.markReceived({ actorId: STAFF, note: "different" }, "evt-9", T3)).toThrow(
        BusinessRuleError,
      );
      expect(rr.receipt?.note).toBeUndefined();
    });

    it("re-attests a legacy staff receipt as manual with attestedFor legacy_state and no transition", () => {
      for (const status of ["package_received", "inspection_completed"] as const) {
        const rr = legacy(status, { receipt: legacyReceipt() });
        expect(rr.markReceived({ actorId: STAFF_2, note: "checked" }, "evt-9", T3)).toBe(
          "reattested",
        );
        expect(rr.status.value).toBe(status);
        expect(rr.pullDomainEvents()).toHaveLength(0);
        expect(rr.receipt?.toStored()).toEqual({
          kind: "manual_receipt",
          actorId: STAFF_2,
          at: T3.toISOString(),
          note: "checked",
          attestedFor: "legacy_state",
        });
        expect(rr.attempts.at(-1)?.reference).toBe(`manual-reattest:${RETURN_ID}`);
      }
    });

    it("re-attests a bypassed state that never had any receipt", () => {
      for (const status of ["package_received", "inspection_completed"] as const) {
        const rr = legacy(status);
        expect(rr.receipt).toBeUndefined();
        expect(rr.markReceived({ actorId: STAFF }, "evt-9", T3)).toBe("reattested");
        expect(rr.receipt?.kind).toBe("manual_receipt");
        expect(rr.receipt?.attestedFor).toBe("legacy_state");
      }
    });

    it("then replays the re-attestation and conflicts on a changed note", () => {
      const rr = legacy("package_received", { receipt: legacyReceipt() });
      rr.markReceived({ actorId: STAFF, note: "a" }, "evt-9", T3);
      expect(rr.markReceived({ actorId: STAFF_2, note: "a" }, "evt-10", T3)).toBe("replayed");
      expect(() => rr.markReceived({ actorId: STAFF, note: "b" }, "evt-11", T3)).toThrow(
        BusinessRuleError,
      );
    });

    it("never turns a legacy receipt into manual proof by replay (a legacy receipt is not a manual fact)", () => {
      const rr = legacy("package_received", { receipt: legacyReceipt() });
      expect(rr.isReceiptReplay({ actorId: STAFF })).toBe(false);
      expect(rr.receipt?.kind).toBe("legacy_staff_receipt");
    });

    it("refuses a status that can neither receive nor replay, and a bad note or actor", () => {
      expect(() => returnRequest().markReceived({ actorId: STAFF }, "e", T0)).toThrow(
        BusinessRuleError,
      );
      const approved = returnRequest();
      approved.approve("e1", T0);
      expect(() => approved.markReceived({ actorId: STAFF }, "e", T0)).toThrow(BusinessRuleError);
      expect(() => legacy("items_accepted").markReceived({ actorId: STAFF }, "e", T0)).toThrow(
        BusinessRuleError,
      );
      expect(() => legacy("closed").markReceived({ actorId: STAFF }, "e", T0)).toThrow(
        BusinessRuleError,
      );
      const rma = atRmaGenerated();
      expect(() => rma.markReceived({ actorId: " " }, "e", T0)).toThrow(ValidationError);
      expect(() => rma.markReceived({ actorId: STAFF, note: "  " }, "e", T0)).toThrow(
        ValidationError,
      );
      expect(() => rma.markReceived({ actorId: STAFF, note: "x".repeat(501) }, "e", T0)).toThrow(
        ValidationError,
      );
      expect(rma.status.value).toBe("rma_generated");
      expect(rma.receipt).toBeUndefined();
    });
  });

  describe("receiveLegacy", () => {
    it("records an unverified legacy staff receipt that is never manual evidence", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "warehouse-1", "cb-1", "evt-3", T1);
      expect(rr.status.value).toBe("package_received");
      expect(rr.receipt?.toStored()).toEqual({
        kind: "legacy_staff_receipt",
        actorId: STAFF,
        at: T1.toISOString(),
        source: "warehouse-1",
        callbackId: "cb-1",
      });
      expect(rr.receipt?.isManual).toBe(false);
      const callback = rr.attempts.find((a) => a.kind === "warehouse_callback");
      expect(callback?.reference).toBe('legacy_staff_v2|["warehouse-1","cb-1"]');
    });

    it("cannot be used to forge a manual receipt, however the callback is spelled", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "manual", "manual_receipt", "evt-3", T1);
      expect(rr.receipt?.kind).toBe("legacy_staff_receipt");
      expect(rr.receipt?.attestedFor).toBeUndefined();
    });

    it("only walks rma_generated -> package_received", () => {
      expect(() => returnRequest().receiveLegacy(STAFF, "s", "c", "e", T0)).toThrow(
        BusinessRuleError,
      );
      const received = atPackageReceived();
      expect(() => received.receiveLegacy(STAFF, "s", "c", "e", T0)).toThrow(BusinessRuleError);
    });

    it("never satisfies restock", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "s", "c", "evt-3", T1);
      inspect(rr, LINE_A, true, 2);
      inspect(rr, LINE_B, true, 3);
      expect(rr.status.value).toBe("inspection_completed");
      const error = refusal(() =>
        rr.acceptItems(
          [
            { orderItemRef: LINE_A, disposition: disposition("restock") },
            { orderItemRef: LINE_B, disposition: disposition("discard") },
          ],
          "evt-5",
          T3,
        ),
      );
      expect(error.refusalCode).toBe("RETURN_EVIDENCE_MISSING");
      expect(error.details).toEqual({ missing: [{ kind: "receipt" }] });
      expect(rr.status.value).toBe("inspection_completed");
    });
  });

  describe("legacy callback replay and receipt immutability", () => {
    const callbackAttempt = (n: number, reference: string) =>
      ReturnAttempt.create(
        UniqueEntityId.from(`0000000c-0000-4000-8000-0000000004${String(n).padStart(2, "0")}`),
        "warehouse_callback",
        "succeeded",
        T0,
        reference,
      );
    const preWave = (status: ReturnStatusValue, references: readonly string[]): ReturnRequest =>
      ReturnRequest.reconstitute(
        UniqueEntityId.from(RETURN_ID),
        ORDER,
        twoLines(),
        ReturnStatus.from(status),
        4,
        { attempts: references.map((reference, i) => callbackAttempt(i, reference)) },
      );

    it("stores a NEW callback as an unambiguous tuple, so distinct (source, callback) pairs never collide", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "a:b", "c", "evt-3", T1);
      const stored = rr.attempts.find((a) => a.kind === "warehouse_callback")?.reference;
      expect(stored).toBe(newReference("a:b", "c"));
      expect(stored).toBe('legacy_staff_v2|["a\\u003ab","c"]');
      expect(stored).not.toContain(":"); // every pre-wave key has a raw colon: the alphabets are disjoint
      expect(rr.legacyCallbackState("a:b", "c")).toBe("replayed");
      for (const [source, callback] of [
        ["a", "b:c"],
        ["legacy_staff:a:b", "c"],
        ["legacy_staff_v2:a:b", "c"],
        ["legacy_staff_v2|a", "b"],
        ["a:b", "c "],
        ["A:B", "c"],
        ["a", "b"],
        ["", ""],
      ] as const) {
        expect(rr.legacyCallbackState(source, callback), `${source} / ${callback}`).toBe("none");
      }
    });

    it("a stored new-format reference can never be spelled by an old `source:callbackId` request (it holds no raw colon at all)", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "x", "y", "evt-3", T1);
      const spelled = rr.attempts.find((a) => a.kind === "warehouse_callback")?.reference ?? "";
      expect(spelled).not.toContain(":");
      // whatever split of the spelling a request uses, `source:callbackId` carries a colon the stored key lacks
      for (let cut = 1; cut < spelled.length; cut += 1) {
        expect(
          rr.legacyCallbackState(spelled.slice(0, cut), spelled.slice(cut)),
          `cut ${cut}`,
        ).toBe("none");
      }
    });

    it("new pairs holding colons and literal backslash-u text stay distinct, before and after the manual upgrade", () => {
      const pairs: ReadonlyArray<readonly [string, string]> = [
        ["a:b", "c"],
        ["a", "b:c"],
        ["a\\u003ab", "c"], // literal backslash-u-0-0-3-a text, NOT a colon
        ["a", "b\\u003ac"],
        ["a\\", "u003ab"],
        ["a:b\\u003a", "c"],
      ];
      for (const [stored, ...others] of pairs.map(
        (pair, i, all) => [pair, ...all.filter((_, j) => j !== i)] as const,
      )) {
        const rr = atRmaGenerated();
        rr.receiveLegacy(STAFF, stored[0], stored[1], "evt-3", T1);
        const check = (label: string) => {
          expect(rr.legacyCallbackState(stored[0], stored[1]), `${label} exact`).toBe("replayed");
          for (const other of others) {
            expect(
              rr.legacyCallbackState(other[0], other[1]),
              `${label} ${stored} vs ${other}`,
            ).toBe("none");
          }
        };
        check("before upgrade");
        expect(rr.markReceived({ actorId: STAFF_2 }, "evt-4", T2)).toBe("reattested");
        check("after upgrade");
      }
      // all the references differ pairwise
      const references = pairs.map(([s, c]) => newReference(s, c));
      expect(new Set(references).size).toBe(pairs.length);
    });

    it("keeps pre-wave keys that START with the new namespace as OLD keys: exact pairs replay, one-colon only, multi-colon is ambiguous", () => {
      // (a) `legacy_staff_v2:cb-1` was the exact pre-wave key of (legacy_staff_v2, cb-1): one colon, a genuine replay
      const one = preWave("package_received", ["legacy_staff_v2:cb-1"]);
      expect(one.legacyCallbackState("legacy_staff_v2", "cb-1")).toBe("replayed");
      expect(one.legacyCallbackState("a", "b")).toBe("none");
      // (b) `legacy_staff_v2:a:b` has two splits: both are review, never skipped by a prefix rule
      const two = preWave("package_received", ["legacy_staff_v2:a:b"]);
      expect(two.legacyCallbackState("legacy_staff_v2", "a:b")).toBe("ambiguous");
      expect(two.legacyCallbackState("legacy_staff_v2:a", "b")).toBe("ambiguous");
      expect(two.legacyCallbackState("a", "b")).toBe("none");
      // (c) the old key of (legacy_staff_v2, ["a","b"]) must not read as a duplicate of the unrelated (a, b)
      const json = preWave("package_received", ['legacy_staff_v2:["a","b"]']);
      expect(json.legacyCallbackState("legacy_staff_v2", '["a","b"]')).toBe("replayed");
      expect(json.legacyCallbackState("a", "b")).toBe("none");
    });

    it("recognises a genuinely pre-wave row only by its exact, unambiguous `source:callbackId` reference", () => {
      const rr = preWave("package_received", ["warehouse-1:cb-1"]);
      expect(rr.legacyCallbackState("warehouse-1", "cb-1")).toBe("replayed");
      expect(rr.legacyCallbackState("warehouse-1", "cb-2")).toBe("none");
      expect(rr.legacyCallbackState("warehouse-2", "cb-1")).toBe("none");
    });

    it("refuses an ambiguous pre-wave encoding instead of inferring equality (any split of it is ambiguous)", () => {
      const rr = preWave("package_received", ["a:b:c"]);
      expect(rr.legacyCallbackState("a", "b:c")).toBe("ambiguous");
      expect(rr.legacyCallbackState("a:b", "c")).toBe("ambiguous");
      expect(rr.legacyCallbackState("x", "y")).toBe("none");
      // a new-format attempt is its own exact key and never matches through the old comparison
      const mixed = preWave("package_received", [newReference("a", "b:c")]);
      expect(mixed.legacyCallbackState("a", "b:c")).toBe("replayed");
      expect(mixed.legacyCallbackState("a:b", "c")).toBe("none");
    });

    it("keeps exact dedup after the staff upgraded the legacy receipt to a manual one", () => {
      const rr = atRmaGenerated();
      rr.receiveLegacy(STAFF, "warehouse-1", "cb-1", "evt-3", T1);
      expect(rr.markReceived({ actorId: STAFF_2 }, "evt-4", T2)).toBe("reattested");
      expect(rr.receipt?.isManual).toBe(true);
      expect(rr.legacyCallbackState("warehouse-1", "cb-1")).toBe("replayed");
      expect(rr.legacyCallbackState("warehouse-1", "cb-2")).toBe("none");
    });

    it("never overwrites an existing receipt at rma_generated: receiveLegacy refuses before any attempt or transition", () => {
      for (const existing of [legacyReceipt(), manualReceiptAt(T0)]) {
        const rr = ReturnRequest.reconstitute(
          UniqueEntityId.from(RETURN_ID),
          ORDER,
          twoLines(),
          ReturnStatus.from("rma_generated"),
          4,
          { receipt: existing },
        );
        expect(() => rr.receiveLegacy(STAFF_2, "w", "cb-9", "evt-3", T3)).toThrow(
          BusinessRuleError,
        );
        expect(rr.status.value).toBe("rma_generated");
        expect(rr.attempts).toHaveLength(0);
        expect(rr.pullDomainEvents()).toHaveLength(0);
        expect(rr.receipt).toBe(existing);
      }
    });

    it("markReceived does not replace an existing LEGACY receipt at rma_generated (re-attestation is only for package_received / inspection_completed)", () => {
      const rr = ReturnRequest.reconstitute(
        UniqueEntityId.from(RETURN_ID),
        ORDER,
        twoLines(),
        ReturnStatus.from("rma_generated"),
        4,
        { receipt: legacyReceipt() },
      );
      expect(() => rr.markReceived({ actorId: STAFF_2 }, "evt-3", T3)).toThrow(BusinessRuleError);
      expect(rr.status.value).toBe("rma_generated");
      expect(rr.receipt?.kind).toBe("legacy_staff_receipt");
      expect(rr.attempts).toHaveLength(0);
      expect(rr.pullDomainEvents()).toHaveLength(0);
    });

    it("an exact manual replay at rma_generated stays a replay and a different note stays a conflict", () => {
      const rr = ReturnRequest.reconstitute(
        UniqueEntityId.from(RETURN_ID),
        ORDER,
        twoLines(),
        ReturnStatus.from("rma_generated"),
        4,
        { receipt: manualReceiptAt(T0) },
      );
      expect(rr.markReceived({ actorId: STAFF_2 }, "evt-3", T3)).toBe("replayed");
      expect(() => rr.markReceived({ actorId: STAFF, note: "other" }, "evt-3", T3)).toThrow(
        BusinessRuleError,
      );
      expect(rr.attempts).toHaveLength(0);
      expect(rr.status.value).toBe("rma_generated");
    });
  });

  describe("recordInspection", () => {
    it("refuses an item that is not a stored line, a wrong confirmed quantity and a blank actor", () => {
      const rr = atPackageReceived();
      const unknown = thrown(() => inspect(rr, "00000000-0000-4000-8000-0000000000aa", true, 2));
      expect(unknown).toBeInstanceOf(ValidationError);
      expect((unknown as ValidationError).fields[0]?.field).toBe("itemRef");
      for (const quantity of [1, 3, 0, -2, 2.5, Number.NaN]) {
        const error = thrown(() => inspect(rr, LINE_A, true, quantity));
        expect(error, `quantity ${quantity}`).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).fields[0]?.field).toBe("confirmedQuantity");
      }
      expect(() => inspect(rr, LINE_A, true, 2, " ")).toThrow(ValidationError);
      expect(() => inspect(rr, LINE_A, true, 2, STAFF, "  ")).toThrow(ValidationError);
      expect(() => inspect(rr, LINE_A, true, 2, STAFF, "x".repeat(501))).toThrow(ValidationError);
      expect(rr.inspections).toHaveLength(0);
    });

    it("matches a line by its canonical (case-insensitive) uuid", () => {
      const rr = atPackageReceived();
      const upper = LINE_A.toUpperCase();
      expect(inspect(rr, upper, true, 2).changed).toBe(true);
      expect(rr.inspections[0]?.itemRef).toBe(LINE_A);
      expect(inspect(rr, LINE_A, true, 2).changed).toBe(false);
    });

    it("replays and conflicts through a differently-cased spelling of the same line, and the stored history keeps the first spelling", () => {
      const rr = atPackageReceived();
      inspect(rr, LINE_A.toUpperCase(), true, 2, STAFF, "ok");
      expect(rr.inspections[0]?.itemRef).toBe(LINE_A);
      const attempts = rr.attempts.length;
      const sameFacts = {
        itemRef: LINE_A.toUpperCase(),
        passed: true,
        confirmedQuantity: 2,
        actorId: STAFF,
        note: "ok",
      };
      expect(rr.isInspectionReplay(sameFacts)).toBe(true);
      expect(inspect(rr, LINE_A, true, 2, STAFF, "ok")).toEqual({
        changed: false,
        completed: false,
      });
      expect(
        refusal(() => inspect(rr, LINE_A.toUpperCase(), false, 2, STAFF, "ok")).refusalCode,
      ).toBe("RETURN_INSPECTION_CONFLICT");
      expect(rr.inspections).toHaveLength(1);
      expect(rr.attempts).toHaveLength(attempts);
    });

    it("treats an exact repeat as a no-op: no entry, no attempt, no event, no completion", () => {
      const rr = atPackageReceived();
      inspect(rr, LINE_A, true, 2, STAFF, "ok");
      const attempts = rr.attempts.length;
      expect(inspect(rr, LINE_A, true, 2, STAFF_2, " ok ")).toEqual({
        changed: false,
        completed: false,
      });
      expect(rr.inspections).toHaveLength(1);
      expect(rr.attempts).toHaveLength(attempts);
      expect(
        rr.isInspectionReplay({
          itemRef: LINE_A,
          passed: true,
          confirmedQuantity: 2,
          actorId: STAFF,
          note: "ok",
        }),
      ).toBe(true);
    });

    it("conflicts on a changed result or a changed note and reports what is stored", () => {
      const rr = atPackageReceived();
      inspect(rr, LINE_A, true, 2, STAFF, "ok");
      const changed = refusal(() => inspect(rr, LINE_A, false, 2, STAFF, "ok"));
      expect(changed.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
      expect(changed.details).toEqual({ itemRef: LINE_A, stored: { passed: true, note: "ok" } });
      const note = refusal(() => inspect(rr, LINE_A, true, 2, STAFF, "different"));
      expect(note.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
      const dropped = refusal(() => inspect(rr, LINE_A, true, 2, STAFF));
      expect(dropped.details).toEqual({ itemRef: LINE_A, stored: { passed: true, note: "ok" } });
      expect(rr.inspections).toHaveLength(1);
    });

    it("completes inspection exactly once, in the save of the last line, with one event", () => {
      const rr = atPackageReceived();
      expect(inspect(rr, LINE_A, true, 2).completed).toBe(false);
      expect(rr.pullDomainEvents()).toHaveLength(0);
      expect(inspect(rr, LINE_B, true, 3).completed).toBe(true);
      const events = rr.pullDomainEvents();
      expect(events).toHaveLength(1);
      expect(rr.status.value).toBe("inspection_completed");
      expect(inspect(rr, LINE_B, true, 3)).toEqual({ changed: false, completed: false });
      expect(rr.pullDomainEvents()).toHaveLength(0);
    });

    it("replays the same complete facts after auto-completion and conflicts on changed facts", () => {
      const rr = atInspectionCompleted();
      expect(inspect(rr, LINE_A, true, 2)).toEqual({ changed: false, completed: false });
      expect(refusal(() => inspect(rr, LINE_A, false, 2)).refusalCode).toBe(
        "RETURN_INSPECTION_CONFLICT",
      );
      expect(rr.status.value).toBe("inspection_completed");
    });

    it("replays identical facts in any later status but records nothing new there", () => {
      const rr = atInspectionCompleted();
      rr.acceptItems(
        [
          { orderItemRef: LINE_A, disposition: disposition("restock") },
          { orderItemRef: LINE_B, disposition: disposition("restock") },
        ],
        "evt-5",
        T3,
      );
      expect(inspect(rr, LINE_B, true, 3).changed).toBe(false);
      expect(() => inspect(rr, LINE_B, false, 3)).toThrow(ReturnRefusalError);
      const fresh = legacy("items_accepted");
      expect(() => inspect(fresh, LINE_A, true, 2)).toThrow(BusinessRuleError);
    });

    it("refuses before a package is received", () => {
      const rma = atRmaGenerated();
      expect(() => inspect(rma, LINE_A, true, 2)).toThrow(BusinessRuleError);
      expect(() => inspect(returnRequest(), LINE_A, true, 2)).toThrow(BusinessRuleError);
    });

    it("re-attests a stored legacy inspection (no actor, no quantity) keeping the prior fact", () => {
      const rr = legacy("package_received", {
        receipt: legacyReceipt(),
        inspections: [legacyInspection(LINE_A, true, "old note"), legacyInspection(LINE_B, false)],
      });
      expect(
        rr.isInspectionReplay({
          itemRef: LINE_A,
          passed: true,
          confirmedQuantity: 2,
          actorId: STAFF,
        }),
      ).toBe(false);
      expect(inspect(rr, LINE_A, true, 2, STAFF_2, "re-checked", T3)).toEqual({
        changed: true,
        completed: false,
      });
      expect(rr.inspections).toHaveLength(3);
      expect(rr.inspections[0]?.actorId).toBeUndefined();
      expect(rr.inspections[0]?.note).toBe("old note");
      expect(rr.inspections[0]?.occurredAt).toEqual(T0);
      const attested = rr.inspections[2];
      expect(attested?.itemRef).toBe(LINE_A);
      expect(attested?.actorId).toBe(STAFF_2);
      expect(attested?.confirmedQuantity).toBe(2);
      expect(attested?.occurredAt).toEqual(T3);
      expect(rr.status.value).toBe("package_received");
    });

    it("completes an already fully inspected legacy package_received once every line is confirmed", () => {
      const rr = legacy("package_received", {
        inspections: [legacyInspection(LINE_A, true), legacyInspection(LINE_B, true)],
      });
      expect(inspect(rr, LINE_A, true, 2).completed).toBe(false);
      expect(inspect(rr, LINE_B, true, 3).completed).toBe(true);
      expect(rr.status.value).toBe("inspection_completed");
      expect(rr.pullDomainEvents()).toHaveLength(1);
    });

    it("never flips a previous fail to pass (nor silently any other stored result)", () => {
      const rr = legacy("package_received", {
        inspections: [legacyInspection(LINE_A, false, "cracked")],
      });
      const error = refusal(() => inspect(rr, LINE_A, true, 2));
      expect(error.refusalCode).toBe("RETURN_INSPECTION_CONFLICT");
      expect(error.details).toEqual({
        itemRef: LINE_A,
        stored: { passed: false, note: "cracked" },
      });
      const stored = legacy("package_received", { inspections: [legacyInspection(LINE_A, true)] });
      expect(refusal(() => inspect(stored, LINE_A, false, 2)).refusalCode).toBe(
        "RETURN_INSPECTION_CONFLICT",
      );
      expect(rr.inspections).toHaveLength(1);
    });

    it("enters a missing inspection and re-attests a stored one in a bypassed inspection_completed", () => {
      const rr = legacy("inspection_completed", { inspections: [legacyInspection(LINE_A, true)] });
      expect(inspect(rr, LINE_A, true, 2)).toEqual({ changed: true, completed: false });
      expect(inspect(rr, LINE_B, false, 3)).toEqual({ changed: true, completed: false });
      expect(rr.status.value).toBe("inspection_completed");
      expect(rr.pullDomainEvents()).toHaveLength(0);
      expect(rr.inspectionCoverage().complete).toBe(true);
    });

    describe("ambiguous inspection history is REVIEW, never coverage", () => {
      const UNKNOWN = "0000000b-0000-4000-8000-0000000000bb";
      const entry = (n: number) =>
        `0000000c-0000-4000-8000-0000000003${String(n).padStart(2, "0")}`;
      const manual = (): ReturnReceipt => {
        const made = ReturnReceipt.manual({ actorId: STAFF, at: T1 });
        if (!made.ok) throw new Error("invalid fixture");
        return made.value;
      };
      const entryOf = (
        n: number,
        itemRef: string,
        passed: boolean,
        evidence?: { actorId?: string; confirmedQuantity?: number },
      ) =>
        ReturnInspection.create(
          UniqueEntityId.from(entry(n)),
          itemRef,
          passed,
          T1,
          undefined,
          evidence,
        );
      const fullA = (n: number, passed = true) =>
        entryOf(n, LINE_A, passed, { actorId: STAFF, confirmedQuantity: 2 });
      const fullB = (n: number, passed = true) =>
        entryOf(n, LINE_B, passed, { actorId: STAFF, confirmedQuantity: 3 });

      /**
       * ONE defect each; every other fact is valid (the other line carries unique full evidence). `lineState` is the
       * state the defective line must report (absent for an unknown reference, which no line owns).
       */
      const defects: Array<{
        name: string;
        history: () => ReturnInspection[];
        lineState?: string;
      }> = [
        {
          name: "an extra unknown inspection",
          history: () => [fullA(1), fullB(2), entryOf(3, UNKNOWN, true)],
        },
        {
          name: "two agreeing legacy entries for one line",
          history: () => [entryOf(1, LINE_A, true), entryOf(2, LINE_A, true), fullB(3)],
          lineState: "review",
        },
        {
          name: "a staff-confirmed quantity that is not the line quantity",
          history: () => [
            entryOf(1, LINE_A, true, { actorId: STAFF, confirmedQuantity: 1 }),
            fullB(2),
          ],
          lineState: "review",
        },
        {
          name: "two full entries for one line",
          history: () => [fullA(1), fullA(2), fullB(3)],
          lineState: "review",
        },
        {
          name: "a legacy entry and a full attestation that disagree",
          history: () => [entryOf(1, LINE_A, false), fullA(2, true), fullB(3)],
          lineState: "review",
        },
        {
          name: "a legacy entry, its attestation and a third sibling",
          history: () => [entryOf(1, LINE_A, true), fullA(2), entryOf(3, LINE_A, true), fullB(4)],
          lineState: "review",
        },
        {
          name: "a full entry spelled in uppercase duplicating a lowercase one",
          history: () => [
            fullA(1),
            entryOf(2, LINE_A.toUpperCase(), true, { actorId: STAFF_2, confirmedQuantity: 2 }),
            fullB(3),
          ],
          lineState: "review",
        },
      ];

      const snapshot = (rr: ReturnRequest) => ({
        status: rr.status.value,
        inspections: rr.inspections.length,
        attempts: rr.attempts.length,
        dispositions: rr.items.map((i) => i.disposition?.value ?? null),
      });

      for (const defect of defects) {
        it(`${defect.name}: reported as review, refused for inspection and for accept, nothing written (inspection_completed)`, () => {
          const rr = legacy("inspection_completed", {
            receipt: manual(),
            inspections: defect.history(),
          });
          const coverage = rr.inspectionCoverage();
          expect(coverage.review).toBe(true);
          expect(coverage.complete).toBe(false);
          if (defect.lineState !== undefined) {
            expect(coverage.lines.some((l) => l.state === defect.lineState)).toBe(true);
          } else {
            expect(coverage.unknownRefs).toEqual([UNKNOWN]);
          }
          const before = snapshot(rr);
          for (const act of [
            () => inspect(rr, LINE_A, true, 2, STAFF_2),
            () => inspect(rr, LINE_B, true, 3, STAFF_2),
            () =>
              rr.acceptItems(
                [
                  { orderItemRef: LINE_A, disposition: disposition("discard") },
                  { orderItemRef: LINE_B, disposition: disposition("discard") },
                ],
                "evt-5",
                T3,
              ),
            () =>
              rr.acceptItems(
                [
                  { orderItemRef: LINE_A, disposition: disposition("restock") },
                  { orderItemRef: LINE_B, disposition: disposition("restock") },
                ],
                "evt-5",
                T3,
              ),
          ]) {
            const error = refusal(act);
            expect(error.refusalCode).toBe("RETURN_REVIEW_REQUIRED");
            expect(error.details).toMatchObject({ orderRef: ORDER });
          }
          expect(snapshot(rr)).toEqual(before);
          expect(rr.pullDomainEvents()).toHaveLength(0);
          expect(
            rr.isInspectionReplay({
              itemRef: LINE_B,
              passed: true,
              confirmedQuantity: 3,
              actorId: STAFF,
            }),
          ).toBe(false);
        });

        it(`${defect.name}: the last confirmation can never complete the inspection (package_received)`, () => {
          const rr = legacy("package_received", {
            receipt: manual(),
            inspections: defect.history(),
          });
          const before = snapshot(rr);
          for (const [ref, quantity] of [
            [LINE_A, 2],
            [LINE_B, 3],
          ] as const) {
            expect(refusal(() => inspect(rr, ref, true, quantity, STAFF_2)).refusalCode).toBe(
              "RETURN_REVIEW_REQUIRED",
            );
          }
          expect(snapshot(rr)).toEqual(before);
          expect(rr.status.value).toBe("package_received");
          expect(rr.pullDomainEvents()).toHaveLength(0);
        });
      }

      it("the review reasons name the ambiguous line, or the unknown reference", () => {
        const dup = legacy("inspection_completed", {
          inspections: [fullA(1), fullA(2), fullB(3)],
        });
        const dupError = refusal(() => inspect(dup, LINE_B, true, 3));
        expect(dupError.details).toEqual({
          orderRef: ORDER,
          reasons: [{ code: "INSPECTION_AMBIGUOUS", returnId: RETURN_ID, orderItemRef: LINE_A }],
        });
        const unknown = legacy("inspection_completed", {
          inspections: [fullA(1), fullB(2), entryOf(3, UNKNOWN, true)],
        });
        const unknownError = refusal(() => inspect(unknown, LINE_B, true, 3));
        expect(unknownError.details).toEqual({
          orderRef: ORDER,
          reasons: [{ code: "UNKNOWN_LINE", returnId: RETURN_ID, orderItemRef: UNKNOWN }],
        });
      });

      it("still re-attests each legitimate legacy shape (missing actor only, missing quantity only, both missing) and then completes", () => {
        const shapes: Array<
          [string, { actorId?: string; confirmedQuantity?: number } | undefined]
        > = [
          ["missing actor only", { confirmedQuantity: 2 }],
          ["missing quantity only", { actorId: STAFF }],
          ["both missing", undefined],
        ];
        for (const [name, evidence] of shapes) {
          const rr = legacy("package_received", {
            receipt: manual(),
            inspections: [entryOf(1, LINE_A, true, evidence), fullB(2)],
          });
          const coverage = rr.inspectionCoverage();
          expect(coverage.review, name).toBe(false);
          expect(
            coverage.lines.map((l) => l.state),
            name,
          ).toEqual(["legacy", "full"]);
          expect(inspect(rr, LINE_A, true, 2, STAFF_2), name).toEqual({
            changed: true,
            completed: true,
          });
          expect(rr.status.value, name).toBe("inspection_completed");
          expect(rr.inspections, name).toHaveLength(3);
          // the predecessor and its matching attestation are exactly the allowed pair
          const after = rr.inspectionCoverage();
          expect(
            after.lines.map((l) => l.state),
            name,
          ).toEqual(["full", "full"]);
          expect(after.review, name).toBe(false);
          expect(after.complete, name).toBe(true);
          rr.acceptItems(
            [
              { orderItemRef: LINE_A, disposition: disposition("restock") },
              { orderItemRef: LINE_B, disposition: disposition("restock") },
            ],
            "evt-5",
            T3,
          );
          expect(rr.status.value, name).toBe("items_accepted");
        }
      });

      it("still rejects an ambiguous inspected return (rejection never needs inspection evidence)", () => {
        const rr = legacy("inspection_completed", { inspections: [fullA(1), fullA(2), fullB(3)] });
        rr.rejectItems("damaged", "evt-5", T3, STAFF);
        expect(rr.status.value).toBe("items_rejected");
        expect(rr.rejection?.note).toBe("damaged");
      });

      it("a wrong confirmed quantity on a stored entry is review, not a missing or legacy one", () => {
        const rr = legacy("inspection_completed", {
          inspections: [
            entryOf(1, LINE_A, true, { actorId: STAFF, confirmedQuantity: 1 }),
            entryOf(2, LINE_B, true),
          ],
        });
        expect(rr.inspectionCoverage().lines.map((l) => l.state)).toEqual(["review", "legacy"]);
        expect(rr.inspectionCoverage().review).toBe(true);
      });
    });
  });

  describe("acceptItems (strict)", () => {
    it("stores the decision only after strict acceptance succeeds", () => {
      const rr = atInspectionCompleted();
      const decision = AcceptDecision.create(
        STAFF,
        T3,
        [
          { orderItemRef: LINE_A, disposition: "restock", itemId: null },
          { orderItemRef: LINE_B, disposition: "discard", itemId: null },
        ],
        [],
      );
      rr.acceptItems(
        [
          { orderItemRef: LINE_A, disposition: disposition("restock") },
          { orderItemRef: LINE_B, disposition: disposition("discard") },
        ],
        "evt-5",
        T3,
        decision,
      );
      expect(rr.acceptDecision?.intentDigest).toBe(decision.intentDigest);
      expect(rr.storedDecision).toHaveProperty("accept");
    });
    const both = (a: string, b: string) => [
      { orderItemRef: LINE_A, disposition: disposition(a) },
      { orderItemRef: LINE_B, disposition: disposition(b) },
    ];

    it("accepts exactly one disposition per stored line, matching canonical refs, and records them", () => {
      const rr = atInspectionCompleted();
      rr.pullDomainEvents();
      rr.acceptItems(
        [
          { orderItemRef: LINE_B.toUpperCase(), disposition: disposition("refurbish") },
          { orderItemRef: LINE_A, disposition: disposition("restock") },
        ],
        "evt-5",
        T3,
      );
      expect(rr.status.value).toBe("items_accepted");
      expect(rr.items.map((i) => i.disposition?.value)).toEqual(["restock", "refurbish"]);
      expect(rr.attempts.at(-1)).toMatchObject({ kind: "accept", outcome: "succeeded" });
    });

    it("refuses extra, duplicate and missing lines with item-level fields and changes nothing", () => {
      const rr = atInspectionCompleted();
      const cases: Array<
        [string, Array<{ orderItemRef: string; disposition: ReturnDisposition }>, string]
      > = [
        ["missing", [{ orderItemRef: LINE_A, disposition: disposition("restock") }], "items"],
        [
          "extra",
          [
            ...both("restock", "discard"),
            {
              orderItemRef: "00000000-0000-4000-8000-0000000000cc",
              disposition: disposition("discard"),
            },
          ],
          "items.2",
        ],
        [
          "duplicate",
          [
            { orderItemRef: LINE_A, disposition: disposition("restock") },
            { orderItemRef: LINE_A.toUpperCase(), disposition: disposition("discard") },
            { orderItemRef: LINE_B, disposition: disposition("discard") },
          ],
          "items.1",
        ],
        ["empty", [], "items"],
      ];
      for (const [name, items, field] of cases) {
        const error = thrown(() => rr.acceptItems(items, "evt-5", T3));
        expect(error, name).toBeInstanceOf(ValidationError);
        expect(
          (error as ValidationError).fields.map((f) => f.field),
          name,
        ).toContain(field);
      }
      expect(rr.status.value).toBe("inspection_completed");
      expect(rr.items.every((i) => i.disposition === undefined)).toBe(true);
      expect(rr.attempts.some((a) => a.kind === "accept")).toBe(false);
    });

    it("refuses a restock of a failed line (422) but allows a failed line with a non-stock disposition", () => {
      const rr = atInspectionCompleted(true, false);
      const error = thrown(() => rr.acceptItems(both("restock", "restock"), "evt-5", T3));
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).fields.map((f) => f.field)).toEqual(["items.1"]);
      expect(rr.status.value).toBe("inspection_completed");
      rr.acceptItems(both("restock", "discard"), "evt-5", T3);
      expect(rr.status.value).toBe("items_accepted");
    });

    it("refuses an incomplete inspection with the missing lines named (receipt not needed without restock)", () => {
      const rr = atInspectionCompleted();
      const bypassed = legacy("inspection_completed", {
        inspections: [legacyInspection(LINE_A, true)],
      });
      const error = refusal(() => bypassed.acceptItems(both("discard", "discard"), "evt-5", T3));
      expect(error.refusalCode).toBe("RETURN_EVIDENCE_MISSING");
      expect(error.details).toEqual({
        missing: [
          { kind: "inspection", itemRef: LINE_A },
          { kind: "inspection", itemRef: LINE_B },
        ],
      });
      expect(rr.status.value).toBe("inspection_completed");
      expect(bypassed.status.value).toBe("inspection_completed");
    });

    it("needs a manual receipt for any restock line but not for a non-stock-only acceptance", () => {
      const withLegacyReceipt = (): ReturnRequest => {
        const rr = legacy("inspection_completed", { receipt: legacyReceipt() });
        inspect(rr, LINE_A, true, 2);
        inspect(rr, LINE_B, true, 3);
        return rr;
      };
      const restock = withLegacyReceipt();
      const error = refusal(() => restock.acceptItems(both("restock", "discard"), "evt-5", T3));
      expect(error.details).toEqual({ missing: [{ kind: "receipt" }] });
      const nonStock = withLegacyReceipt();
      nonStock.acceptItems(both("discard", "refurbish"), "evt-5", T3);
      expect(nonStock.status.value).toBe("items_accepted");
      const missingBoth = legacy("inspection_completed");
      const combined = refusal(() =>
        missingBoth.acceptItems(both("restock", "discard"), "evt-5", T3),
      );
      expect(combined.details).toEqual({
        missing: [
          { kind: "receipt" },
          { kind: "inspection", itemRef: LINE_A },
          { kind: "inspection", itemRef: LINE_B },
        ],
      });
    });

    it("accepts a restock once the legacy receipt was re-attested as manual", () => {
      const rr = legacy("inspection_completed", { receipt: legacyReceipt() });
      inspect(rr, LINE_A, true, 2);
      inspect(rr, LINE_B, true, 3);
      expect(rr.markReceived({ actorId: STAFF }, "evt-9", T3)).toBe("reattested");
      rr.acceptItems(both("restock", "restock"), "evt-5", T3);
      expect(rr.status.value).toBe("items_accepted");
    });

    it("refuses any other status with a 409", () => {
      for (const rr of [returnRequest(), atRmaGenerated(), atPackageReceived()]) {
        expect(() => rr.acceptItems(both("discard", "discard"), "evt-5", T3)).toThrow(
          BusinessRuleError,
        );
      }
    });
  });

  describe("rejectItems", () => {
    it("records the actor, time and note and the failed accept attempt, inventing no evidence", () => {
      const rr = legacy("inspection_completed");
      rr.rejectItems("damaged beyond repair", "evt-5", T3, STAFF);
      expect(rr.status.value).toBe("items_rejected");
      expect(rr.rejection?.actorId).toBe(STAFF);
      expect(rr.rejection?.decidedAt).toEqual(T3);
      expect(rr.rejection?.note).toBe("damaged beyond repair");
      expect(rr.attempts.at(-1)).toMatchObject({ kind: "accept", outcome: "failed" });
      expect(rr.receipt).toBeUndefined();
      expect(rr.inspections).toHaveLength(0);
      expect(rr.storedDecision).toEqual({
        reject: { actorId: STAFF, decidedAt: T3.toISOString(), note: "damaged beyond repair" },
      });
    });

    it("works without a note and keeps the three-argument form", () => {
      const rr = atInspectionCompleted();
      rr.rejectItems(undefined, "evt-5", T3);
      expect(rr.status.value).toBe("items_rejected");
      expect(rr.rejection).toBeUndefined();
      const withActor = atInspectionCompleted();
      withActor.rejectItems(undefined, "evt-5", T3, STAFF);
      expect(withActor.rejection?.note).toBeUndefined();
      expect(withActor.storedDecision).toEqual({
        reject: { actorId: STAFF, decidedAt: T3.toISOString() },
      });
    });

    it("refuses a bad note and any status but inspection_completed", () => {
      expect(() => atInspectionCompleted().rejectItems("  ", "e", T3, STAFF)).toThrow(
        ValidationError,
      );
      expect(() => atInspectionCompleted().rejectItems("x".repeat(501), "e", T3, STAFF)).toThrow(
        ValidationError,
      );
      expect(() => atPackageReceived().rejectItems("n", "e", T3, STAFF)).toThrow(BusinessRuleError);
      expect(() => returnRequest().rejectItems("n", "e", T3, STAFF)).toThrow(BusinessRuleError);
    });

    it("preserves the other stored decision keys and reads only a well-formed stored rejection", () => {
      const keep = ReturnRequest.reconstitute(
        UniqueEntityId.from(RETURN_ID),
        ORDER,
        twoLines(),
        ReturnStatus.from("inspection_completed"),
        3,
        { decision: { other: 1 } },
      );
      keep.rejectItems("n", "e", T3, STAFF);
      expect(keep.storedDecision).toMatchObject({ other: 1, reject: { actorId: STAFF } });
      for (const stored of [
        { reject: {} },
        { reject: null },
        { reject: { note: "x" } },
        { reject: { actorId: STAFF, decidedAt: "nope" } },
      ]) {
        const rr = ReturnRequest.reconstitute(
          UniqueEntityId.from(RETURN_ID),
          ORDER,
          twoLines(),
          ReturnStatus.from("items_rejected"),
          3,
          { decision: stored },
        );
        expect(rr.rejection).toBeUndefined();
        expect(rr.storedDecision).toEqual(stored);
      }
    });
  });
});
