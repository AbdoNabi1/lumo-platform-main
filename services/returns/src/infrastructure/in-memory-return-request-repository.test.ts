import { describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { ReturnRequest } from "../domain/return-request";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnSubmission } from "../domain/value-objects/return-submission";
import { InMemoryReturnRequestRepository } from "./in-memory-return-request-repository";
import { ReturnsEventTranslator } from "./returns-event-translator";

const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";
const ORDER = "00000000-0000-4000-8000-0000000000f1";
const LINE = "00000000-0000-4000-8000-0000000000a1";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const DIGEST = "b".repeat(64);

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function ok<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid value object");
  return result.value;
}

function newReturn(
  returnId: string,
  options: { orderRef?: string; createdAt?: Date; key?: string } = {},
): ReturnRequest {
  const item = ReturnItem.create(
    UniqueEntityId.from(LINE),
    LINE,
    ok(ProductRef.create("product-1")),
    1,
    ok(ReturnReason.create("defective")),
  );
  return ReturnRequest.create(UniqueEntityId.from(returnId), options.orderRef ?? ORDER, [item], {
    createdAt: options.createdAt,
    submission:
      options.key === undefined ? undefined : ok(ReturnSubmission.create(options.key, DIGEST)),
  });
}

function setup(now?: () => Date) {
  const outboxStore = new InMemoryOutboxStore();
  const repo = new InMemoryReturnRequestRepository({
    outbox: new OutboxWriter({
      store: outboxStore,
      translator: new ReturnsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => T0 },
      producer: "returns",
    }),
    context: rootEventContext({ generate: () => "evt-x" }),
    ...(now === undefined ? {} : { now }),
  });
  return { repo, outboxStore };
}

describe("InMemoryReturnRequestRepository", () => {
  it("lists an order's returns ascending by createdAt then id, with tied timestamps broken by id", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    const later = new Date(T0.getTime() + 1000);
    await repo.save(newReturn(id(9), { createdAt: later }), TENANT_A);
    await repo.save(newReturn(id(3), { createdAt: T0 }), TENANT_A);
    await repo.save(newReturn(id(2), { createdAt: T0 }), TENANT_A);
    expect((await repo.listByOrder(ORDER, TENANT_A)).map((r) => r.id.toString())).toEqual([
      id(2),
      id(3),
      id(9),
    ]);
    expect(await repo.listByOrder("00000000-0000-4000-8000-0000000000f2", TENANT_A)).toEqual([]);
  });

  it("matches a historical case/whitespace alias of the order ref and never casts or matches a different spelling", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    const upper = "0000000A-0000-4000-8000-0000000000F1";
    await repo.save(newReturn(id(1), { orderRef: upper, createdAt: T0 }), TENANT_A);
    await repo.save(
      newReturn(id(2), {
        orderRef: "0000000a-0000-4000-8000-0000000000f1",
        createdAt: new Date(T0.getTime() + 1),
      }),
      TENANT_A,
    );
    const canonical = "0000000a-0000-4000-8000-0000000000f1";
    expect((await repo.listByOrder(canonical, TENANT_A)).map((r) => r.id.toString())).toEqual([
      id(1),
      id(2),
    ]);
    expect((await repo.listByOrder(`  ${upper}\n`, TENANT_A)).map((r) => r.id.toString())).toEqual([
      id(1),
      id(2),
    ]);
    expect(await repo.listByOrder("0000000a-0000-4000-8000-0000000000f", TENANT_A)).toEqual([]);
    // non-UUID legacy text keeps working on exact (trimmed/lowercased) text
    await repo.save(newReturn(id(3), { orderRef: "Legacy-1" }), TENANT_A);
    expect((await repo.listByOrder(" legacy-1 ", TENANT_A)).map((r) => r.id.toString())).toEqual([
      id(3),
    ]);
  });

  it("findByOrderRef answers the NEWEST (createdAt desc, id desc) and null when none", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    await repo.save(newReturn(id(5), { createdAt: T0 }), TENANT_A);
    await repo.save(newReturn(id(4), { createdAt: new Date(T0.getTime() - 5000) }), TENANT_A);
    expect((await repo.findByOrderRef(ORDER, TENANT_A))?.id.toString()).toBe(id(5));
    expect(await repo.findByOrderRef("no-such-order", TENANT_A)).toBeNull();
  });

  it("stamps a strictly increasing createdAt on an aggregate saved without one, even on one clock tick", async () => {
    expect.hasAssertions();
    const { repo } = setup(() => T0);
    await repo.save(newReturn(id(8)), TENANT_A);
    await repo.save(newReturn(id(7)), TENANT_A);
    // created in this order although id(7) sorts first: the creation order wins over the id tie-break
    expect((await repo.listByOrder(ORDER, TENANT_A)).map((r) => r.id.toString())).toEqual([
      id(8),
      id(7),
    ]);
    expect((await repo.findByOrderRef(ORDER, TENANT_A))?.id.toString()).toBe(id(7));
  });

  it("findBySubmissionKey is unique per tenant: same key in another tenant is a different row, a duplicate is refused", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { key: "key-1" }), TENANT_A);
    await repo.save(newReturn(id(2), { key: "key-1" }), TENANT_B);
    expect((await repo.findBySubmissionKey("key-1", TENANT_A))?.id.toString()).toBe(id(1));
    expect((await repo.findBySubmissionKey("key-1", TENANT_B))?.id.toString()).toBe(id(2));
    expect(await repo.findBySubmissionKey("other", TENANT_A)).toBeNull();
    await expect(repo.save(newReturn(id(3), { key: "key-1" }), TENANT_A)).rejects.toBeInstanceOf(
      ConcurrencyError,
    );
    expect(await repo.findById(id(3), TENANT_A)).toBeNull();
    // unkeyed creates never collide
    await repo.save(newReturn(id(4)), TENANT_A);
    await repo.save(newReturn(id(5)), TENANT_A);
  });

  it("never crosses tenants on any read", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { key: "key-1" }), TENANT_A);
    expect(await repo.findById(id(1), TENANT_B)).toBeNull();
    expect(await repo.listByOrder(ORDER, TENANT_B)).toEqual([]);
    expect(await repo.findByOrderRef(ORDER, TENANT_B)).toBeNull();
    expect(await repo.findBySubmissionKey("key-1", TENANT_B)).toBeNull();
  });

  it("compare-and-swaps on version: a stale writer gets ConcurrencyError, the winner's write stands", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    const a = await repo.findById(id(1), TENANT_A);
    const b = await repo.findById(id(1), TENANT_A);
    if (a === null || b === null) throw new Error("setup failed");
    expect(a.version).toBe(1);
    a.approve("evt-1", T0);
    b.reject("evt-2", T0, "no");
    await repo.save(a, TENANT_A);
    await expect(repo.save(b, TENANT_A)).rejects.toBeInstanceOf(ConcurrencyError);
    const final = await repo.findById(id(1), TENANT_A);
    expect(final?.status.value).toBe("approved");
    expect(final?.version).toBe(2);
    // a never-saved aggregate at version > 0 is a lost row, not an insert
    const ghost = ReturnRequest.reconstitute(
      UniqueEntityId.from(id(77)),
      ORDER,
      a.items,
      a.status,
      4,
    );
    await expect(repo.save(ghost, TENANT_A)).rejects.toBeInstanceOf(ConcurrencyError);
  });

  it("hands out a fresh aggregate per read: mutating it without saving changes nothing stored", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    const first = await repo.findById(id(1), TENANT_A);
    first?.approve("evt-1", T0);
    expect((await repo.findById(id(1), TENANT_A))?.status.value).toBe("requested");
  });

  it("registers an undo on a rollback journal: a rolled-back create and a rolled-back update both restore the prior state", async () => {
    expect.hasAssertions();
    const { repo, outboxStore } = setup();
    const undos: Array<() => void> = [];
    const journal = { onRollback: (undo: () => void) => void undos.push(undo) };
    const rollback = (): void => {
      for (const undo of undos.reverse()) undo();
      undos.length = 0;
    };

    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A, journal);
    expect(await repo.findById(id(1), TENANT_A)).not.toBeNull();
    rollback();
    expect(await repo.findById(id(1), TENANT_A)).toBeNull();

    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    const loaded = await repo.findById(id(1), TENANT_A);
    if (loaded === null) throw new Error("setup failed");
    loaded.approve("evt-1", T0);
    const before = outboxStore.snapshot().length;
    await repo.save(loaded, TENANT_A, journal);
    expect((await repo.findById(id(1), TENANT_A))?.status.value).toBe("approved");
    expect(outboxStore.snapshot().length).toBeGreaterThan(before);
    rollback();
    const restored = await repo.findById(id(1), TENANT_A);
    expect(restored?.status.value).toBe("requested");
    expect(restored?.version).toBe(1);
    expect(restored?.attempts).toHaveLength(0);
    expect(outboxStore.snapshot().length).toBe(before);
  });

  it('listByOrderTolerant marks a row whose inspection time is an impossible date or "0" unreadable (siblings kept); an exact ISO time hydrates', async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    const raw = (n: number, occurredAt: string) => ({
      id: id(n),
      orderRef: ORDER,
      items: [
        { orderItemRef: LINE, productRef: "product-1", quantity: 1, reason: { code: "defective" } },
      ],
      status: "package_received",
      approval: {},
      rmaNumber: null,
      inspections: [{ id: id(n + 100), itemRef: LINE, passed: true, occurredAt }],
      refundDecision: {},
      version: 1,
      createdAt: new Date(T0.getTime() + n),
      submissionKey: null,
      submissionDigest: null,
      decision: {},
      receiptEvidence: {},
    });
    repo.seedRawRow(TENANT_A, raw(2, "2026-02-31T00:00:00.000Z"));
    repo.seedRawRow(TENANT_A, raw(3, "0"));
    repo.seedRawRow(TENANT_A, raw(4, "2026-03-03T10:20:30.456Z"));
    const listing = await repo.listByOrderTolerant(ORDER, TENANT_A);
    expect(listing.returns.map((r) => r.id.toString())).toEqual([id(1), id(4)]);
    expect(listing.returns[1]?.inspections[0]?.occurredAt.toISOString()).toBe(
      "2026-03-03T10:20:30.456Z",
    );
    expect(listing.unreadable.map((u) => u.returnId).sort()).toEqual([id(2), id(3)]);
    await expect(repo.listByOrder(ORDER, TENANT_A)).rejects.toThrow(/Corrupt return row/);
  });

  it("listByOrderTolerant names a row that cannot hydrate (id + order ref only) and keeps the rest; the strict list throws instead of omitting it", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    repo.seedRawRow(TENANT_A, {
      id: id(2),
      orderRef: ORDER.toUpperCase(),
      items: [{ orderItemRef: LINE, productRef: "", quantity: 1, reason: { code: "x" } }],
      status: "requested",
      approval: {},
      rmaNumber: null,
      inspections: [],
      refundDecision: {},
      version: 1,
      createdAt: new Date(T0.getTime() + 5),
      submissionKey: null,
      submissionDigest: null,
      decision: {},
      receiptEvidence: {},
    });
    const listing = await repo.listByOrderTolerant(ORDER, TENANT_A);
    expect(listing.returns.map((r) => r.id.toString())).toEqual([id(1)]);
    expect(listing.unreadable).toEqual([{ returnId: id(2), orderRef: ORDER.toUpperCase() }]);
    await expect(repo.listByOrder(ORDER, TENANT_A)).rejects.toThrow(/Corrupt return row/);
    expect((await repo.listByOrderTolerant(ORDER, TENANT_B)).unreadable).toEqual([]);
  });

  it("reloads equal-timestamp attempts in sequence order and a subsequent append continues it (shuffled stored rows)", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await repo.save(newReturn(id(1), { createdAt: T0 }), TENANT_A);
    const a = await repo.findById(id(1), TENANT_A);
    if (a === null) throw new Error("setup failed");
    a.approve("evt-1", T0);
    a.generateRma("RMA-1", "evt-2", T0);
    a.markReceived({ actorId: "00000000-0000-4000-8000-0000000000b1" }, "evt-3", T0);
    await repo.save(a, TENANT_A);

    // the store hands its rows back in a different order (what an unordered SQL read may do): rebuild through a
    // reversed attempt list to prove the aggregate, not row order, owns the sequence
    const reloaded = await repo.findById(id(1), TENANT_A);
    if (reloaded === null) throw new Error("setup failed");
    expect(reloaded.attempts.map((x) => x.kind)).toEqual(["approval", "rma", "receive"]);
    const reversed = ReturnRequest.reconstitute(
      reloaded.id,
      reloaded.orderRef,
      reloaded.items,
      reloaded.status,
      reloaded.version,
      { attempts: [...reloaded.attempts].reverse(), createdAt: reloaded.createdAt },
    );
    expect(reversed.attempts.map((x) => x.kind)).toEqual(["approval", "rma", "receive"]);
    // the last (only) line's full inspection completes the inspection, and its attempt continues the recovered sequence
    reversed.recordInspection(
      {
        itemRef: LINE,
        passed: true,
        confirmedQuantity: 1,
        actorId: "00000000-0000-4000-8000-0000000000b1",
      },
      "evt-4",
      T0,
    );
    await repo.save(reversed, TENANT_A);
    const final = await repo.findById(id(1), TENANT_A);
    expect(final?.attempts.map((x) => x.kind)).toEqual([
      "approval",
      "rma",
      "receive",
      "inspection",
    ]);
    expect(final?.status.value).toBe("inspection_completed");
    const ids = final?.attempts.map((x) => x.id.toString()) ?? [];
    expect(new Set(ids).size).toBe(ids.length);
  });
});
