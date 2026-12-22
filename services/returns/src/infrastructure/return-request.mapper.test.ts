import { describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { UnexpectedError } from "@platform/utils";
import { ReturnRequest } from "../domain/return-request";
import { AcceptDecision } from "../domain/value-objects/accept-decision";
import { ReturnDisposition } from "../domain/value-objects/return-disposition";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnStatus } from "../domain/value-objects/return-status";
import { ReturnSubmission } from "../domain/value-objects/return-submission";
import { InMemoryReturnRequestRepository } from "./in-memory-return-request-repository";
import {
  ReturnRequestMapper,
  type AttemptRow,
  type ReturnRequestRow,
} from "./return-request.mapper";
import { ReturnsEventTranslator } from "./returns-event-translator";

const TENANT = "tenant-a";
const RETURN_ID = "00000000-0000-4000-8000-000000000001";
const LINE_1 = "00000000-0000-4000-8000-0000000000a1";
const LINE_2 = "00000000-0000-4000-8000-0000000000a2";
const ORDER = "00000000-0000-4000-8000-0000000000f1";
const CREATED = new Date("2026-12-01T10:00:00.000Z");
const DIGEST = "a".repeat(64);

function ok<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid value object");
  return result.value;
}

function line(ref: string, variantRef?: string | null): ReturnItem {
  return ReturnItem.create(
    UniqueEntityId.from(ref),
    ref,
    ok(ProductRef.create("product-1")),
    2,
    ok(ReturnReason.create("defective", "arrived broken")),
    undefined,
    variantRef,
  );
}

function legacyRow(overrides: Partial<ReturnRequestRow> = {}): ReturnRequestRow {
  return {
    id: RETURN_ID,
    orderRef: ORDER,
    items: [
      { orderItemRef: LINE_1, productRef: "product-1", quantity: 1, reason: { code: "defective" } },
    ],
    status: "requested",
    approval: {},
    rmaNumber: null,
    inspections: [],
    refundDecision: {},
    version: 3,
    createdAt: CREATED,
    submissionKey: null,
    submissionDigest: null,
    decision: {},
    receiptEvidence: {},
    ...overrides,
  };
}

function repository() {
  return new InMemoryReturnRequestRepository({
    outbox: new OutboxWriter({
      store: new InMemoryOutboxStore(),
      translator: new ReturnsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => CREATED },
      producer: "returns",
    }),
    context: rootEventContext({ generate: () => "evt-x" }),
  });
}

describe("ReturnRequestMapper", () => {
  describe("semantic validation of stored accept evidence against the return", () => {
    const ITEM = "00000000-0000-4000-8000-0000000000c1";
    const WAREHOUSE = "00000000-0000-4000-8000-0000000000d1";
    type Line = Record<string, unknown>;
    interface Fixture {
      readonly status?: string;
      readonly items?: readonly Line[];
      readonly intent?: readonly Line[];
      readonly outcomes?: readonly Line[];
      readonly extra?: Record<string, unknown>;
      readonly approval?: ReturnRequestRow["approval"];
      readonly attempts?: readonly AttemptRow[];
    }
    function persistedLine(overrides: Line = {}): Line {
      return {
        orderItemRef: LINE_1,
        productRef: "product-1",
        quantity: 2,
        reason: { code: "defective" },
        disposition: "restock",
        ...overrides,
      };
    }
    function intentLine(overrides: Line = {}): Line {
      return { orderItemRef: LINE_1, disposition: "restock", itemId: ITEM, ...overrides };
    }
    function outcomeLine(overrides: Line = {}): Line {
      return {
        orderItemRef: LINE_1,
        disposition: "restock",
        requestedQuantity: 2,
        appliedQuantity: 2,
        outcome: "restocked",
        itemId: ITEM,
        warehouseId: WAREHOUSE,
        ...overrides,
      };
    }
    /** A coherent accepted return unless a field is overridden; the stored digest always matches the stored intent. */
    function acceptedRow(fixture: Fixture = {}): ReturnRequestRow {
      const decision = AcceptDecision.create(
        "staff",
        CREATED,
        (fixture.intent ?? [intentLine()]) as never,
        (fixture.outcomes ?? [outcomeLine()]) as never,
      );
      return legacyRow({
        status: fixture.status ?? "items_accepted",
        items: (fixture.items ?? [persistedLine()]) as never,
        decision: { accept: decision.toStored(), ...fixture.extra },
        ...(fixture.approval === undefined ? {} : { approval: fixture.approval }),
      });
    }
    function attempt(kind: string, outcome: string): AttemptRow {
      return {
        id: `00000000-0000-4000-8000-0000000000e${kind === "accept" ? (outcome === "failed" ? 2 : 1) : 3}`,
        kind,
        outcome,
        reference: null,
        occurredAt: CREATED,
      };
    }

    it.each([
      ["a coherent accepted return", {}],
      ["a resolved refund", { status: "refund_requested" }],
      ["a resolved replacement", { status: "replacement_requested" }],
      ["a resolved repair", { status: "repair_requested" }],
      ["a closed return after an accepted resolution", { status: "closed" }],
      [
        "a legitimate unchosen exhausted null/null capped zero",
        {
          intent: [intentLine({ itemId: null })],
          outcomes: [
            outcomeLine({
              appliedQuantity: 0,
              outcome: "capped",
              itemId: null,
              warehouseId: null,
            }),
          ],
        },
      ],
      [
        "a non-stock-only accept",
        {
          items: [persistedLine({ disposition: "discard" })],
          intent: [intentLine({ disposition: "discard", itemId: null })],
          outcomes: [
            outcomeLine({
              disposition: "discard",
              appliedQuantity: 0,
              outcome: "no_stock_effect",
              itemId: null,
              warehouseId: null,
            }),
          ],
        },
      ],
      [
        "a closed return with an approved approval and clean attempts",
        {
          status: "closed",
          approval: { approved: true, decidedAt: CREATED.toISOString() },
          attempts: [attempt("accept", "succeeded"), attempt("resolution", "succeeded")],
        },
      ],
    ] as [string, Fixture][])("hydrates %s", async (_name, fixture) => {
      expect.hasAssertions();
      const row = acceptedRow(fixture);
      const repo = repository();
      repo.seedRawRow(TENANT, row, fixture.attempts);
      expect(ReturnRequestMapper.toDomain(row, fixture.attempts).acceptDecision).toBeDefined();
      const listing = await repo.listByOrderTolerant(ORDER, TENANT);
      expect(listing.unreadable).toEqual([]);
      expect(listing.returns).toHaveLength(1);
    });

    it("hydrates a legacy accepted return that carries no accept proof", () => {
      expect.hasAssertions();
      const row = legacyRow({ status: "items_accepted", decision: {} });
      expect(ReturnRequestMapper.toDomain(row).acceptDecision).toBeUndefined();
    });

    it("does not invalidate legacy rows without accept proof for carrying rejection evidence", () => {
      expect.hasAssertions();
      const row = legacyRow({
        status: "closed",
        approval: { approved: false, decidedAt: CREATED.toISOString() },
        decision: { reject: {} },
      });
      const read = ReturnRequestMapper.toDomain(row, [attempt("accept", "failed")]);
      expect(read.acceptDecision).toBeUndefined();
      expect(read.status.value).toBe("closed");
    });

    it.each([
      ["status inspection_completed", { status: "inspection_completed" }],
      ["status items_rejected", { status: "items_rejected" }],
      ["status package_received", { status: "package_received" }],
      ["two empty arrays with a matching digest", { intent: [], outcomes: [] }],
      [
        "a changed requested quantity",
        { outcomes: [outcomeLine({ requestedQuantity: 3, appliedQuantity: 3 })] },
      ],
      [
        "an outcome kind that contradicts a discard line",
        {
          items: [persistedLine({ disposition: "discard" })],
          intent: [intentLine({ disposition: "discard", itemId: null })],
          outcomes: [outcomeLine({ disposition: "discard" })],
        },
      ],
      [
        "a persisted disposition that differs from the decision",
        { items: [persistedLine({ disposition: "discard" })] },
      ],
      [
        "a persisted line with no disposition",
        { items: [persistedLine({ disposition: undefined })] },
      ],
      [
        "evidence that covers fewer lines than the return",
        {
          items: [persistedLine(), persistedLine({ orderItemRef: LINE_2 })],
        },
      ],
      [
        "evidence for a line that is not in the return",
        {
          intent: [intentLine(), intentLine({ orderItemRef: LINE_2 })],
          outcomes: [outcomeLine(), outcomeLine({ orderItemRef: LINE_2 })],
        },
      ],
      [
        "an explicit choice that the outcome ignored",
        { outcomes: [outcomeLine({ itemId: WAREHOUSE })] },
      ],
      [
        "absence carrying stock identities",
        {
          outcomes: [outcomeLine({ appliedQuantity: 0, outcome: "no_recorded_deduction" })],
        },
      ],
      [
        "a stored rejection beside the accept",
        { extra: { reject: { actorId: "staff", at: "2026-12-01T10:00:00.000Z" } } },
      ],
      ["an opaque reject key beside the accept", { extra: { reject: {} } }],
      [
        "a closed accept with a rejected approval",
        { status: "closed", approval: { approved: false, decidedAt: CREATED.toISOString() } },
      ],
      [
        "an accept with a rejected approval and no reject key",
        { approval: { approved: false, decidedAt: CREATED.toISOString() } },
      ],
      [
        "a closed accept with a failed accept attempt and no reject key",
        { status: "closed", attempts: [attempt("accept", "failed")] },
      ],
      [
        "an accepted return with a failed accept attempt",
        { attempts: [attempt("accept", "succeeded"), attempt("accept", "failed")] },
      ],
    ] as [string, Fixture][])("marks %s unreadable, never replayable", async (_name, fixture) => {
      expect.hasAssertions();
      const row = acceptedRow(fixture);
      const repo = repository();
      repo.seedRawRow(TENANT, row, fixture.attempts);
      expect(() => ReturnRequestMapper.toDomain(row, fixture.attempts)).toThrow(
        /Corrupt return row/,
      );
      const listing = await repo.listByOrderTolerant(ORDER, TENANT);
      expect(listing.returns).toEqual([]);
      expect(listing.unreadable).toEqual([{ returnId: RETURN_ID, orderRef: ORDER }]);
    });
  });
  it("rehydrates a durable accept decision through the in-memory repository and refuses malformed decisions", async () => {
    expect.hasAssertions();
    const decision = AcceptDecision.create(
      "staff",
      CREATED,
      [{ orderItemRef: LINE_1, disposition: "discard", itemId: null }],
      [
        {
          orderItemRef: LINE_1,
          disposition: "discard",
          requestedQuantity: 1,
          appliedQuantity: 0,
          outcome: "no_stock_effect",
          itemId: null,
          warehouseId: null,
        },
      ],
    );
    const repo = repository();
    repo.seedRawRow(
      TENANT,
      legacyRow({
        status: "items_accepted",
        items: [
          {
            orderItemRef: LINE_1,
            productRef: "product-1",
            quantity: 1,
            reason: { code: "defective" },
            disposition: "discard",
          },
        ],
        decision: { accept: decision.toStored() },
      }),
    );
    const loaded = await repo.findById(RETURN_ID, TENANT);
    expect(loaded?.acceptDecision?.intentDigest).toBe(decision.intentDigest);
    expect(loaded?.acceptDecision?.decidedAt.toISOString()).toBe(CREATED.toISOString());
    expect(loaded?.acceptDecision?.outcomes).toEqual(decision.outcomes);
    expect(ReturnRequestMapper.toRow(loaded as ReturnRequest, TENANT).decision).toEqual({
      accept: decision.toStored(),
    });
    if (loaded === null) throw new Error("missing fixture");
    await repo.save(loaded, TENANT);
    expect((await repo.findById(RETURN_ID, TENANT))?.acceptDecision?.intentDigest).toBe(
      decision.intentDigest,
    );
    expect(ReturnRequestMapper.toDomain(legacyRow()).acceptDecision).toBeUndefined();
    for (const bad of [
      {},
      { ...decision.toStored(), decidedAt: "2026-02-31T10:00:00.000Z" },
      { ...decision.toStored(), intentDigest: "bad" },
    ]) {
      repo.seedRawRow(TENANT, legacyRow({ decision: { accept: bad } }));
      const listing = await repo.listByOrderTolerant(ORDER, TENANT);
      expect(listing.unreadable).toEqual([{ returnId: RETURN_ID, orderRef: ORDER }]);
    }
  });
  it("round-trips items with their variantRef and a disposition through the mapper-backed repository across an update (the omission regression)", async () => {
    expect.hasAssertions();
    const repo = repository();
    const created = ReturnRequest.create(
      UniqueEntityId.from(RETURN_ID),
      ORDER,
      [line(LINE_1, "variant-red"), line(LINE_2, null)],
      { createdAt: CREATED },
    );
    await repo.save(created, TENANT);

    const loaded = await repo.findById(RETURN_ID, TENANT);
    if (loaded === null) throw new Error("setup failed");
    expect(loaded.items.map((i) => [i.orderItemRef, i.variantRef])).toEqual([
      [LINE_1, "variant-red"],
      [LINE_2, null],
    ]);
    // an update that changes a line field: the disposition must survive the save (items are part of the update)
    loaded.items[0]?.setDisposition(ok(ReturnDisposition.create("restock")));
    await repo.save(loaded, TENANT);

    const reloaded = await repo.findById(RETURN_ID, TENANT);
    expect(reloaded?.items[0]?.disposition?.value).toBe("restock");
    expect(reloaded?.items[0]?.variantRef).toBe("variant-red");
    expect(reloaded?.items[1]?.disposition).toBeUndefined();
  });

  it("toRow writes variantRef (null for a variant-less line) and disposition into the items JSON", () => {
    expect.hasAssertions();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [
      line(LINE_1, "variant-red"),
      line(LINE_2),
    ]);
    const row = ReturnRequestMapper.toRow(rr, TENANT);
    expect(row.items.map((i) => i.variantRef)).toEqual(["variant-red", null]);
    expect(row.version).toBe(1);
    expect(row.tenantId).toBe(TENANT);
  });

  it("round-trips the submission key and digest, and createdAt", () => {
    expect.hasAssertions();
    const submission = ok(ReturnSubmission.create("key-1", DIGEST));
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [line(LINE_1)], {
      createdAt: CREATED,
      submission,
    });
    const row = ReturnRequestMapper.toRow(rr, TENANT);
    expect(row.submissionKey).toBe("key-1");
    expect(row.submissionDigest).toBe(DIGEST);
    expect(row.createdAt).toEqual(CREATED);

    const back = ReturnRequestMapper.toDomain(
      legacyRow({
        submissionKey: row.submissionKey,
        submissionDigest: row.submissionDigest,
        createdAt: CREATED,
      }),
    );
    expect(back.submission?.key).toBe("key-1");
    expect(back.submission?.digest).toBe(DIGEST);
    expect(back.createdAt).toEqual(CREATED);
  });

  it("an unkeyed create stores a null key and digest; a half-set pair is a corrupt row", () => {
    expect.hasAssertions();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [line(LINE_1)]);
    const row = ReturnRequestMapper.toRow(rr, TENANT);
    expect([row.submissionKey, row.submissionDigest]).toEqual([null, null]);
    expect(row.createdAt).toBeUndefined();
    expect(() => ReturnRequestMapper.toDomain(legacyRow({ submissionKey: "k" }))).toThrow(
      UnexpectedError,
    );
    expect(() => ReturnRequestMapper.toDomain(legacyRow({ submissionDigest: DIGEST }))).toThrow(
      UnexpectedError,
    );
    // a digest that is not lowercase hex sha256 cannot be a stored value either
    expect(() =>
      ReturnRequestMapper.toDomain(legacyRow({ submissionKey: "k", submissionDigest: "XYZ" })),
    ).toThrow(UnexpectedError);
  });

  it("stores decision verbatim as an opaque JSON object and the receipt evidence as a validated receipt (defaults {})", async () => {
    expect.hasAssertions();
    const decision = { v: 1, other: { actorId: "u1", anything: [1, { two: 2 }] } };
    const receipt = { kind: "manual_receipt", actorId: "u1", at: "2026-12-01T10:00:00.000Z" };
    const loaded = ReturnRequestMapper.toDomain(legacyRow({ decision, receiptEvidence: receipt }));
    expect(loaded.storedDecision).toEqual(decision);
    expect(loaded.storedReceiptEvidence).toEqual(receipt);
    expect(loaded.receipt?.kind).toBe("manual_receipt");
    const row = ReturnRequestMapper.toRow(loaded, TENANT);
    expect(row.decision).toEqual(decision);
    expect(row.receiptEvidence).toEqual(receipt);

    // and through a real save/reload: an update never clobbers the stored columns with defaults
    const repo = repository();
    const seeded = ReturnRequest.reconstitute(
      UniqueEntityId.from(RETURN_ID),
      ORDER,
      [line(LINE_1)],
      ReturnStatus.requested(),
      0,
      { createdAt: CREATED, decision, receipt: loaded.receipt },
    );
    await repo.save(seeded, TENANT);
    const first = await repo.findById(RETURN_ID, TENANT);
    first?.approve("evt-1", CREATED);
    if (first === null) throw new Error("setup failed");
    await repo.save(first, TENANT);
    const second = await repo.findById(RETURN_ID, TENANT);
    expect(second?.storedDecision).toEqual(decision);
    expect(second?.storedReceiptEvidence).toEqual(receipt);
  });

  it("a fresh aggregate stores the column defaults: empty decision and empty receipt evidence", () => {
    expect.hasAssertions();
    const row = ReturnRequestMapper.toRow(
      ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [line(LINE_1)]),
      TENANT,
    );
    expect(row.decision).toEqual({});
    expect(row.receiptEvidence).toEqual({});
  });

  it("is tolerant of legacy rows: no variantRef, no submission, empty decision/receipt", () => {
    expect.hasAssertions();
    const rr = ReturnRequestMapper.toDomain(legacyRow());
    expect(rr.items[0]?.variantRef).toBeNull();
    expect(rr.submission).toBeUndefined();
    expect(rr.storedDecision).toEqual({});
    expect(rr.storedReceiptEvidence).toEqual({});
    expect(rr.version).toBe(3);
    expect(rr.createdAt).toEqual(CREATED);
  });

  it("a decision or receipt column that is not a JSON object is a corrupt row (fail closed)", () => {
    expect.hasAssertions();
    for (const bad of [null, [], "x", 1] as const) {
      expect(() =>
        ReturnRequestMapper.toDomain(
          legacyRow({ decision: bad as unknown as Record<string, never> }),
        ),
      ).toThrow(UnexpectedError);
      expect(() =>
        ReturnRequestMapper.toDomain(
          legacyRow({ receiptEvidence: bad as unknown as Record<string, never> }),
        ),
      ).toThrow(UnexpectedError);
    }
  });

  it("restores the attempt log in sequence order for equal timestamps whatever order the rows arrive in", () => {
    expect.hasAssertions();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [line(LINE_1)]);
    rr.approve("evt-1", CREATED);
    rr.generateRma("RMA-1", "evt-2", CREATED);
    rr.markReceived({ actorId: "00000000-0000-4000-8000-0000000000b1" }, "evt-3", CREATED);
    const rows = ReturnRequestMapper.toAttemptRows(rr, TENANT).map((a) => ({
      id: a.id,
      kind: a.kind,
      outcome: a.outcome,
      reference: a.reference,
      occurredAt: a.occurredAt,
    }));
    const shuffledRows = [rows[2], rows[0], rows[1]].filter(
      (r): r is NonNullable<typeof r> => r !== undefined,
    );
    const back = ReturnRequestMapper.toDomain(
      legacyRow({ status: "package_received" }),
      shuffledRows,
    );
    expect(back.attempts.map((a) => a.kind)).toEqual(["approval", "rma", "receive"]);
  });
});

describe("ReturnRequestMapper.toDomain: stored shapes are validated before domain values are built (fail closed)", () => {
  const valid = {
    orderItemRef: LINE_1,
    productRef: "product-1",
    quantity: 1,
    reason: { code: "defective" },
  };

  it("a non-array or EMPTY items column is a corrupt row (a return that claims nothing is not a return)", () => {
    expect.hasAssertions();
    for (const items of [[], {}, null, "x", 7]) {
      expect(
        () => ReturnRequestMapper.toDomain(legacyRow({ items: items as never })),
        JSON.stringify(items),
      ).toThrow(UnexpectedError);
    }
  });

  it("an item that is not an object with a text ref/product, a numeric quantity and a reason object is a corrupt row", () => {
    expect.hasAssertions();
    for (const bad of [
      null,
      "x",
      { ...valid, orderItemRef: 7 },
      { ...valid, productRef: undefined },
      { ...valid, quantity: "1" },
      { ...valid, reason: undefined },
      { ...valid, reason: { code: 3 } },
    ]) {
      expect(
        () => ReturnRequestMapper.toDomain(legacyRow({ items: [bad] as never })),
        JSON.stringify(bad),
      ).toThrow(UnexpectedError);
    }
  });

  it("a NON-EMPTY approval must be a real approval: boolean `approved` and a valid decision time; `{}` stays 'no decision'", () => {
    expect.hasAssertions();
    expect(ReturnRequestMapper.toDomain(legacyRow({ approval: {} })).approval).toBeUndefined();
    for (const approval of [
      { note: "legacy" },
      { approved: "yes", decidedAt: "2026-12-01T10:00:00.000Z" },
      { approved: false },
      { approved: false, decidedAt: "not a date" },
      // real calendar instants only: JS silently shifts these, the stored text must round-trip exactly
      { approved: false, decidedAt: "2026-02-31T10:00:00.000Z" },
      { approved: false, decidedAt: "2026-13-01T10:00:00.000Z" },
      { approved: false, decidedAt: "2026-12-01T25:00:00.000Z" },
      { approved: false, decidedAt: "0" },
      { approved: false, decidedAt: "2026-12-01" },
      { approved: false, decidedAt: "2026-12-01T10:00:00Z" },
      { approved: true, decidedAt: 5 },
      [1],
    ]) {
      expect(
        () => ReturnRequestMapper.toDomain(legacyRow({ approval: approval as never })),
        JSON.stringify(approval),
      ).toThrow(UnexpectedError);
    }
    const rejected = ReturnRequestMapper.toDomain(
      legacyRow({
        approval: { approved: false, note: "n", decidedAt: "2026-12-01T10:00:00.000Z" },
      }),
    );
    expect(rejected.approval?.approved).toBe(false);
    const approved = ReturnRequestMapper.toDomain(
      legacyRow({ approval: { approved: true, decidedAt: "2026-12-01T10:00:00.000Z" } }),
    );
    expect(approved.approval?.approved).toBe(true);
  });
});

describe("ReturnRequestMapper: receipt evidence and inspection evidence round-trip (wave 3b-1b-3 T2b)", () => {
  const STAFF = "00000000-0000-4000-8000-0000000000b1";
  const STAFF_2 = "00000000-0000-4000-8000-0000000000b2";
  const LATER = new Date("2026-12-01T12:00:00.000Z");

  it("round-trips a manual receipt, a re-attestation, a legacy staff receipt and full + legacy inspection entries through the mapper-backed repository", async () => {
    expect.hasAssertions();
    const repo = repository();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [line(LINE_1)], {
      createdAt: CREATED,
    });
    rr.approve("evt-1", CREATED);
    rr.generateRma("RMA-1", "evt-2", CREATED);
    rr.markReceived({ actorId: STAFF, note: "box intact" }, "evt-3", CREATED);
    await repo.save(rr, TENANT);

    const first = await repo.findById(RETURN_ID, TENANT);
    expect(first?.receipt?.toStored()).toEqual({
      kind: "manual_receipt",
      actorId: STAFF,
      at: CREATED.toISOString(),
      note: "box intact",
    });
    if (first === null) throw new Error("setup failed");
    // the line quantity is 2: a full inspection by STAFF_2, with a note, completes the inspection
    first.recordInspection(
      { itemRef: LINE_1, passed: false, confirmedQuantity: 2, actorId: STAFF_2, note: "cracked" },
      "evt-4",
      LATER,
    );
    await repo.save(first, TENANT);

    const second = await repo.findById(RETURN_ID, TENANT);
    expect(second?.status.value).toBe("inspection_completed");
    expect(second?.inspections).toHaveLength(1);
    const entry = second?.inspections[0];
    expect([entry?.actorId, entry?.confirmedQuantity, entry?.passed, entry?.note]).toEqual([
      STAFF_2,
      2,
      false,
      "cracked",
    ]);
    expect(entry?.occurredAt).toEqual(LATER);
    expect(second?.inspectionCoverage().complete).toBe(true);
    // the receipt survives later saves untouched
    expect(second?.receipt?.actorId).toBe(STAFF);
    const row = ReturnRequestMapper.toRow(second as ReturnRequest, TENANT);
    expect(row.inspections[0]).toMatchObject({
      actorId: STAFF_2,
      confirmedQuantity: 2,
      occurredAt: LATER.toISOString(),
    });
  });

  it("writes no evidence keys for a pre-wave inspection and reads it back as legacy, not full", () => {
    expect.hasAssertions();
    const legacyInspection = {
      id: "00000000-0000-4000-8000-000000000201",
      itemRef: LINE_1,
      passed: true,
      occurredAt: CREATED.toISOString(),
    };
    const rr = ReturnRequestMapper.toDomain(
      legacyRow({ status: "package_received", inspections: [legacyInspection] }),
    );
    expect(rr.inspections[0]?.actorId).toBeUndefined();
    expect(rr.inspections[0]?.confirmedQuantity).toBeUndefined();
    expect(rr.inspectionCoverage().lines[0]?.state).toBe("legacy");
    const back = ReturnRequestMapper.toRow(rr, TENANT).inspections[0] ?? {};
    expect("actorId" in back).toBe(false);
    expect("confirmedQuantity" in back).toBe(false);
  });

  it("re-attesting a legacy receipt and a legacy inspection survives a save and reload with both entries kept", async () => {
    expect.hasAssertions();
    const repo = repository();
    const legacyReceipt = {
      kind: "legacy_staff_receipt",
      actorId: STAFF,
      at: CREATED.toISOString(),
      source: "warehouse-1",
      callbackId: "cb-1",
    };
    const legacyEntry = {
      id: "00000000-0000-4000-8000-000000000201",
      itemRef: LINE_1,
      passed: true,
      note: "old",
      occurredAt: CREATED.toISOString(),
    };
    repo.seedRawRow(
      TENANT,
      legacyRow({
        status: "package_received",
        receiptEvidence: legacyReceipt,
        inspections: [legacyEntry],
      }),
    );
    const loaded = await repo.findById(RETURN_ID, TENANT);
    if (loaded === null) throw new Error("setup failed");
    expect(loaded.receipt?.kind).toBe("legacy_staff_receipt");
    expect(loaded.markReceived({ actorId: STAFF_2 }, "evt-9", LATER)).toBe("reattested");
    loaded.recordInspection(
      { itemRef: LINE_1, passed: true, confirmedQuantity: 1, actorId: STAFF_2 },
      "evt-10",
      LATER,
    );
    await repo.save(loaded, TENANT);

    const back = await repo.findById(RETURN_ID, TENANT);
    expect(back?.receipt?.toStored()).toEqual({
      kind: "manual_receipt",
      actorId: STAFF_2,
      at: LATER.toISOString(),
      attestedFor: "legacy_state",
    });
    expect(back?.inspections).toHaveLength(2);
    expect(back?.inspections[0]?.note).toBe("old");
    expect(back?.inspections[0]?.actorId).toBeUndefined();
    expect(back?.inspections[1]?.actorId).toBe(STAFF_2);
    expect(back?.status.value).toBe("inspection_completed");
  });

  it("a receipt column that is not exactly a manual or legacy staff receipt is a corrupt row", () => {
    expect.hasAssertions();
    const base = { kind: "manual_receipt", actorId: STAFF, at: CREATED.toISOString() };
    for (const bad of [
      { kind: "manual_receipt" },
      { ...base, kind: "carrier" },
      { ...base, at: "2026-02-31T10:00:00.000Z" },
      { ...base, extra: 1 },
      { ...base, source: "carrier" },
      { kind: "legacy_staff_receipt", actorId: STAFF, at: base.at },
    ]) {
      expect(
        () => ReturnRequestMapper.toDomain(legacyRow({ receiptEvidence: bad as never })),
        JSON.stringify(bad),
      ).toThrow(UnexpectedError);
    }
  });

  it("an inspection column that is not an array of well-formed entries (with well-typed evidence) is a corrupt row", () => {
    expect.hasAssertions();
    const valid = {
      id: "00000000-0000-4000-8000-000000000201",
      itemRef: LINE_1,
      passed: true,
      occurredAt: CREATED.toISOString(),
    };
    expect(
      ReturnRequestMapper.toDomain(legacyRow({ inspections: [valid] })).inspections,
    ).toHaveLength(1);
    for (const bad of [
      null,
      {},
      "x",
      [null],
      [{ ...valid, id: 7 }],
      [{ ...valid, itemRef: undefined }],
      [{ ...valid, passed: "yes" }],
      [{ ...valid, occurredAt: "not a date" }],
      [{ ...valid, note: 5 }],
      [{ ...valid, actorId: 5 }],
      [{ ...valid, actorId: "  " }],
      [{ ...valid, confirmedQuantity: "2" }],
      [{ ...valid, confirmedQuantity: 0 }],
      [{ ...valid, confirmedQuantity: 1.5 }],
    ]) {
      expect(
        () => ReturnRequestMapper.toDomain(legacyRow({ inspections: bad as never })),
        JSON.stringify(bad),
      ).toThrow(UnexpectedError);
    }
  });

  it("an inspection time must round-trip through toISOString exactly (impossible dates, 0 and shifted spellings are corrupt, never invented)", () => {
    expect.hasAssertions();
    const base = {
      id: "00000000-0000-4000-8000-0000000002a1",
      itemRef: LINE_1,
      passed: true,
    };
    const evidence = { actorId: STAFF, confirmedQuantity: 2 };
    for (const [name, extra] of [
      ["legacy entry", {}],
      ["full entry", evidence],
    ] as const) {
      for (const bad of [
        "2026-02-31T00:00:00.000Z", // JS shifts it to March 3
        "2026-02-30T10:00:00.000Z",
        "2026-13-01T10:00:00.000Z",
        "0",
        "",
        "2026-03-03T00:00:00Z", // parses, but toISOString would write .000Z: not what the only writer produced
        "2026-03-03",
        "not a date",
        "2026-03-03T00:00:00.000+02:00",
      ]) {
        expect(
          () =>
            ReturnRequestMapper.toDomain(
              legacyRow({ inspections: [{ ...base, ...extra, occurredAt: bad }] as never }),
            ),
          `${name}: ${JSON.stringify(bad)}`,
        ).toThrow(UnexpectedError);
      }
      // a later entry with a bad time still poisons the row (no entry is silently dropped)
      expect(() =>
        ReturnRequestMapper.toDomain(
          legacyRow({
            inspections: [
              { ...base, ...extra, occurredAt: CREATED.toISOString() },
              {
                ...base,
                ...extra,
                id: "00000000-0000-4000-8000-0000000002a2",
                occurredAt: "2026-02-31T00:00:00.000Z",
              },
            ] as never,
          }),
        ),
      ).toThrow(UnexpectedError);
      // the exact spelling the writer produces round-trips unchanged
      const good = "2026-03-03T10:20:30.456Z";
      const loaded = ReturnRequestMapper.toDomain(
        legacyRow({ inspections: [{ ...base, ...extra, occurredAt: good }] as never }),
      );
      expect(loaded.inspections[0]?.occurredAt.toISOString(), name).toBe(good);
      expect(ReturnRequestMapper.toRow(loaded, TENANT).inspections[0]?.occurredAt, name).toBe(good);
    }
  });

  it("a rejection stored in the decision column survives a reload; a malformed `reject` key hydrates as no rejection", () => {
    expect.hasAssertions();
    const reject = { actorId: STAFF, decidedAt: LATER.toISOString(), note: "no" };
    const rr = ReturnRequestMapper.toDomain(
      legacyRow({ status: "items_rejected", decision: { reject } }),
    );
    expect(rr.rejection?.note).toBe("no");
    expect(ReturnRequestMapper.toRow(rr, TENANT).decision).toEqual({ reject });
    const opaque = ReturnRequestMapper.toDomain(
      legacyRow({ status: "closed", decision: { reject: {} } }),
    );
    expect(opaque.rejection).toBeUndefined();
  });
});
