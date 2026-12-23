import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, type Prisma, type TransactionClient } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { ReturnRequest } from "../domain/return-request";
import { RefundDecision } from "../domain/value-objects/refund-decision";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnDisposition } from "../domain/value-objects/return-disposition";
import { ReturnSubmission } from "../domain/value-objects/return-submission";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";
import { ReturnsEventTranslator } from "./returns-event-translator";
import {
  isSubmissionKeyCollision,
  PrismaReturnRequestRepository,
  SUBMISSION_KEY_INDEX,
} from "./prisma-return-request-repository";
import { ReturnRequestMapper } from "./return-request.mapper";

/**
 * Phase A.25 Task 11 — real-PostgreSQL integration coverage for Returns (previously none). Extra
 * attention to the refund/idempotency behavior A.19-A.21 validated at the Payments/refund layer:
 * here, the concern is that Returns' OWN append-only attempts trail and optimistic locking hold up
 * against a real database. Follows the established reference pattern: gated on `DATABASE_URL_TEST`.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:lumo@localhost:5432/lumo_test pnpm --filter @platform/returns test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

function unwrap<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid VO");
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("PrismaReturnRequestRepository (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-08-14T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };
  const tenantId = `tenant-a25-returns-${crypto.randomUUID().slice(0, 8)}`;
  const staff = "00000000-0000-4000-8000-0000000000b1";

  function wire() {
    const prisma = createTestPrismaClient(databaseUrl);
    const outboxStore = new PrismaOutboxStore(prisma);
    const outbox = new OutboxWriter({
      store: outboxStore,
      translator: new ReturnsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "returns",
    });
    const context = rootEventContext(ids);
    const repository = new PrismaReturnRequestRepository({ prisma, outbox, context });
    // the production unit of work: the tenant scope is applied before any statement of `work`
    const scoped = new PrismaTenantUnitOfWork(prisma);
    const unitOfWork = {
      run: <T>(work: (tx: TransactionClient) => Promise<T>) =>
        scoped.run(tenantId, (tx) => work(tx as TransactionClient)),
    };
    // a scoped unit of work for ANOTHER tenant (the wrapper above is bound to `tenantId`)
    const unitOfWorkFor = (tenant: string) => ({
      run: <T>(work: (tx: TransactionClient) => Promise<T>) =>
        scoped.run(tenant, (tx) => work(tx as TransactionClient)),
    });
    return { prisma, repository, unitOfWork, unitOfWorkFor, outboxStore };
  }

  function returnItem(orderItemRef: string): ReturnItem {
    const productRef = unwrap(ProductRef.create(`product-${ids.generate()}`));
    const reason = unwrap(ReturnReason.create("defective"));
    return ReturnItem.create(
      UniqueEntityId.from(ids.generate()),
      orderItemRef,
      productRef,
      1,
      reason,
    );
  }

  function newReturnRequest(): ReturnRequest {
    const orderItemRef = `order-item-${ids.generate()}`;
    return ReturnRequest.create(UniqueEntityId.from(ids.generate()), `order-${ids.generate()}`, [
      returnItem(orderItemRef),
    ]);
  }

  // --- CRUD -----------------------------------------------------------------------------------

  it("creates and reads a ReturnRequest back exactly (create)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();

    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    const loaded = await repository.findById(rr.id.toString(), tenantId);

    expect(loaded).not.toBeNull();
    expect(loaded?.status.value).toBe("requested");
    expect(loaded?.items).toHaveLength(1);
    await prisma.$disconnect();
  });

  // --- Status transitions ------------------------------------------------------------------------

  it("persists status transitions across saves (update)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const loaded = await repository.findById(rr.id.toString(), tenantId);
    if (loaded === null) throw new Error("setup failed");
    loaded.approve(ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const reloaded = await repository.findById(rr.id.toString(), tenantId);
    expect(reloaded?.status.value).toBe("approved");
    expect(reloaded?.version).toBe(2);
    await prisma.$disconnect();
  });

  // --- Refund relationship ----------------------------------------------------------------------

  it("walks the full RMA lifecycle to a refund decision and reads the relationship back (refund relationship)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const orderItemRef = `order-item-${ids.generate()}`;
    let rr = ReturnRequest.create(UniqueEntityId.from(ids.generate()), `order-${ids.generate()}`, [
      returnItem(orderItemRef),
    ]);
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    rr = (await repository.findById(rr.id.toString(), tenantId))!;
    rr.approve(ids.generate(), clock.now());
    rr.generateRma(`RMA-${ids.generate()}`, ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    rr = (await repository.findById(rr.id.toString(), tenantId))!;
    rr.markReceived({ actorId: staff }, ids.generate(), clock.now());
    rr.recordInspection(
      { itemRef: orderItemRef, passed: true, confirmedQuantity: 1, actorId: staff },
      ids.generate(),
      clock.now(),
    );
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    rr = (await repository.findById(rr.id.toString(), tenantId))!;
    rr.acceptItems(
      [{ orderItemRef, disposition: unwrap(ReturnDisposition.create("restock")) }],
      ids.generate(),
      clock.now(),
    );
    const decision = unwrap(RefundDecision.create("refund", 2500, "USD"));
    rr.decideResolution(decision, ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const final = await repository.findById(rr.id.toString(), tenantId);
    expect(final?.status.value).toBe("refund_requested");
    expect(final?.refundDecision?.outcome).toBe("refund");
    expect(final?.refundDecision?.amountMinor).toBe(2500);
    // The append-only attempts trail records every step exactly once — the observability
    // guarantee the repository's doc comment ("attempts are append-only... never rewritten") is for.
    expect(final?.attempts.map((a) => a.kind)).toEqual([
      "approval",
      "rma",
      "receive",
      "inspection",
      "accept",
      "resolution",
    ]);
    await prisma.$disconnect();
  });

  // --- Constraints / rollback / failure atomicity ------------------------------------------------

  it("rejects an invalid transition rather than silently accepting it (constraints)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const loaded = await repository.findById(rr.id.toString(), tenantId);
    if (loaded === null) throw new Error("setup failed");
    // `requested` cannot jump straight to `rma_generated` — must go through `approved` first.
    expect(() => loaded.generateRma("RMA-X", ids.generate(), clock.now())).toThrow();
    await prisma.$disconnect();
  });

  it("rolls back the whole unit of work when a later step throws (transaction rollback / failure atomicity)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();

    await expect(
      unitOfWork.run(async (tx) => {
        await repository.save(rr, tenantId, tx);
        throw new Error("simulated downstream failure after the return-request write");
      }),
    ).rejects.toThrow("simulated downstream failure");

    const loaded = await repository.findById(rr.id.toString(), tenantId);
    expect(loaded).toBeNull();
    await prisma.$disconnect();
  });

  // --- Concurrent operations ----------------------------------------------------------------------

  it("detects a concurrent update via ConcurrencyError rather than silently overwriting (concurrent operations)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const copyA = await repository.findById(rr.id.toString(), tenantId);
    const copyB = await repository.findById(rr.id.toString(), tenantId);
    if (copyA === null || copyB === null) throw new Error("setup failed");
    copyA.approve(ids.generate(), clock.now());
    copyB.reject(ids.generate(), clock.now());

    await unitOfWork.run((tx) => repository.save(copyA, tenantId, tx));
    await expect(
      unitOfWork.run((tx) => repository.save(copyB, tenantId, tx)),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    const final = await repository.findById(rr.id.toString(), tenantId);
    expect(final?.status.value).toBe("approved"); // B's stale rejection never applied
    await prisma.$disconnect();
  });

  it("rejects true concurrent writes to the same ReturnRequest under real simultaneous transactions", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = newReturnRequest();
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const copyA = await repository.findById(rr.id.toString(), tenantId);
    const copyB = await repository.findById(rr.id.toString(), tenantId);
    if (copyA === null || copyB === null) throw new Error("setup failed");
    copyA.approve(ids.generate(), clock.now());
    copyB.reject(ids.generate(), clock.now());

    const results = await Promise.allSettled([
      unitOfWork.run((tx) => repository.save(copyA, tenantId, tx)),
      unitOfWork.run((tx) => repository.save(copyB, tenantId, tx)),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    await prisma.$disconnect();
  });

  // --- Idempotency ------------------------------------------------------------------------------

  /** A return at `package_received` with a manual receipt, saved; returns its id and its only line's ref. */
  async function receivedReturn(
    repository: PrismaReturnRequestRepository,
    unitOfWork: { run: <T>(work: (tx: TransactionClient) => Promise<T>) => Promise<T> },
  ): Promise<{ id: string; line: string }> {
    const rr = newReturnRequest();
    const line = rr.items[0]!.orderItemRef;
    rr.approve(ids.generate(), clock.now());
    rr.generateRma(`RMA-${ids.generate()}`, ids.generate(), clock.now());
    rr.markReceived({ actorId: staff, note: "box intact" }, ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    return { id: rr.id.toString(), line };
  }

  it("is idempotent recording the same inspection twice at the domain layer (idempotency)", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const { id, line } = await receivedReturn(repository, unitOfWork);
    const input = { itemRef: line, passed: true, confirmedQuantity: 1, actorId: staff };

    let loaded = (await repository.findById(id, tenantId))!;
    expect(loaded.recordInspection(input, ids.generate(), clock.now()).changed).toBe(true);
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));
    const afterFirst = (await repository.findById(id, tenantId))!;

    // the same complete facts again are a replay: no new inspection entry, no new attempt, nothing to save
    loaded = (await repository.findById(id, tenantId))!;
    expect(loaded.isInspectionReplay(input)).toBe(true);
    expect(loaded.recordInspection(input, ids.generate(), clock.now()).changed).toBe(false);
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));
    const afterSecond = (await repository.findById(id, tenantId))!;

    expect(afterSecond.attempts).toHaveLength(afterFirst.attempts.length);
    expect(afterSecond.inspections).toHaveLength(1);
    await prisma.$disconnect();
  });

  // --- T2a storage: items, evidence columns, list/newest, submission key, ordering -----------------

  function keyedReturn(
    orderRef: string,
    key: string,
    createdAt: Date,
    variantRef?: string,
  ): ReturnRequest {
    const productRef = unwrap(ProductRef.create(`product-${ids.generate()}`));
    const reason = unwrap(ReturnReason.create("defective"));
    const line = crypto.randomUUID();
    return ReturnRequest.create(
      UniqueEntityId.from(ids.generate()),
      orderRef,
      [
        ReturnItem.create(
          UniqueEntityId.from(line),
          line,
          productRef,
          1,
          reason,
          undefined,
          variantRef,
        ),
      ],
      { createdAt, submission: unwrap(ReturnSubmission.create(key, "e".repeat(64))) },
    );
  }

  it("persists item dispositions and variantRef across an update", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = keyedReturn(
      crypto.randomUUID(),
      `key-${ids.generate()}`,
      clock.now(),
      "variant-red",
    );
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));

    const loaded = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(loaded.items[0]?.variantRef).toBe("variant-red");
    loaded.items[0]?.setDisposition(unwrap(ReturnDisposition.create("restock")));
    loaded.approve(ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const reloaded = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(reloaded.items[0]?.disposition?.value).toBe("restock");
    expect(reloaded.items[0]?.variantRef).toBe("variant-red");
    expect(reloaded.version).toBe(2);
    await prisma.$disconnect();
  });

  it("stores decision and receipt_evidence raw ({} by default), keeps them through a CAS update, and never touches the submission pair", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = keyedReturn(crypto.randomUUID(), `key-${ids.generate()}`, clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    const raw = await prisma.returnRequest.findFirst({ where: { id: rr.id.toString(), tenantId } });
    expect(raw?.decision).toEqual({});
    expect(raw?.receiptEvidence).toEqual({});

    const decision = { v: 1, probe: ["x", { y: 1 }] };
    const receipt = { kind: "manual_receipt", actorId: "u1", at: clock.now().toISOString() };
    await prisma.returnRequest.updateMany({
      where: { id: rr.id.toString(), tenantId },
      data: { decision, receiptEvidence: receipt },
    });
    const loaded = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(loaded.storedDecision).toEqual(decision);
    expect(loaded.storedReceiptEvidence).toEqual(receipt);
    loaded.approve(ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const after = await prisma.returnRequest.findFirst({
      where: { id: rr.id.toString(), tenantId },
    });
    expect(after?.decision).toEqual(decision);
    expect(after?.receiptEvidence).toEqual(receipt);
    expect(after?.submissionKey).toBe(rr.submission?.key);
    expect(after?.submissionDigest).toBe(rr.submission?.digest);
    await prisma.$disconnect();
  });

  it("lists by order ascending and finds the newest first, alias-aware and never across tenants", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const order = crypto.randomUUID().toLowerCase();
    const t = clock.now().getTime();
    const first = keyedReturn(order.toUpperCase(), `key-${ids.generate()}`, new Date(t));
    const second = keyedReturn(` ${order} `, `key-${ids.generate()}`, new Date(t + 1000));
    const tied = keyedReturn(order, `key-${ids.generate()}`, new Date(t + 1000));
    for (const rr of [second, first, tied]) {
      await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    }
    const expectedTail = [second, tied].map((r) => r.id.toString()).sort();
    const listed = await repository.listByOrder(order, tenantId);
    expect(listed.map((r) => r.id.toString())).toEqual([first.id.toString(), ...expectedTail]);
    const newest = await repository.findByOrderRef(order.toUpperCase(), tenantId);
    expect(newest?.id.toString()).toBe(expectedTail[expectedTail.length - 1]);
    expect(await repository.listByOrder(order, `${tenantId}-other`)).toEqual([]);
    expect(await repository.listByOrder(crypto.randomUUID(), tenantId)).toEqual([]);
    await prisma.$disconnect();
  });

  it("enforces unique (tenant, submission_key): the duplicate insert surfaces ConcurrencyError, another tenant may reuse the key, unkeyed rows never collide", async () => {
    const { prisma, repository, unitOfWork, unitOfWorkFor } = wire();
    const key = `key-${ids.generate()}`;
    const original = keyedReturn(crypto.randomUUID(), key, clock.now());
    await unitOfWork.run((tx) => repository.save(original, tenantId, tx));
    const duplicate = keyedReturn(crypto.randomUUID(), key, clock.now());
    await expect(
      unitOfWork.run((tx) => repository.save(duplicate, tenantId, tx)),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(await repository.findById(duplicate.id.toString(), tenantId)).toBeNull();
    expect((await repository.findBySubmissionKey(key, tenantId))?.id.toString()).toBe(
      original.id.toString(),
    );

    await unitOfWorkFor(`${tenantId}-b`).run((tx) =>
      repository.save(duplicate, `${tenantId}-b`, tx),
    );
    expect((await repository.findBySubmissionKey(key, `${tenantId}-b`))?.id.toString()).toBe(
      duplicate.id.toString(),
    );
    await unitOfWork.run((tx) => repository.save(newReturnRequest(), tenantId, tx));
    await unitOfWork.run((tx) => repository.save(newReturnRequest(), tenantId, tx));
    await prisma.$disconnect();
  });

  it("proves how Prisma reports the partial-unique-index P2002 (code, meta.target, message) so the key collision is detected by name", async () => {
    const { prisma } = wire();
    const key = `key-${ids.generate()}`;
    const make = (): ReturnRequest => keyedReturn(crypto.randomUUID(), key, clock.now());
    const insert = async (rr: ReturnRequest): Promise<void> => {
      const row = ReturnRequestMapper.toRow(rr, tenantId);
      await prisma.returnRequest.create({
        data: {
          ...row,
          items: row.items as unknown as Prisma.InputJsonValue,
          approval: row.approval,
          inspections: row.inspections,
          refundDecision: row.refundDecision,
          decision: row.decision as Prisma.InputJsonObject,
          receiptEvidence: row.receiptEvidence as Prisma.InputJsonObject,
        },
      });
    };
    await insert(make());
    const error = await insert(make()).then(
      () => undefined,
      (caught: unknown) =>
        caught as { code?: string; message?: string; meta?: { target?: unknown } },
    );
    expect(error?.code).toBe("P2002");
    // whichever form Prisma uses for a PARTIAL index, the repository's detector must recognise it
    expect(isSubmissionKeyCollision(error, true)).toBe(true);
    const named =
      JSON.stringify(error?.meta?.target ?? "").includes("submission_key") ||
      (error?.message ?? "").includes(SUBMISSION_KEY_INDEX) ||
      (error?.message ?? "").includes("submission_key");
    console.warn(
      "P2002 on the partial unique index:",
      JSON.stringify({ code: error?.code, meta: error?.meta }),
    );
    // pin the detector to what Prisma really reports: identifiable by name exactly when the error names the index/column
    expect(isSubmissionKeyCollision(error, false)).toBe(named);
    await prisma.$disconnect();
  });

  it("answers null for a non-UUID id without a database error, and records what Prisma itself does with one", async () => {
    const { prisma, repository } = wire();
    expect(await repository.findById("not-a-uuid", tenantId)).toBeNull();
    expect(await repository.findById("", tenantId)).toBeNull();
    const raw = await prisma.returnRequest
      .findFirst({ where: { id: "not-a-uuid", tenantId } })
      .then(
        (row) => ({ resolved: true as const, row }),
        (caught: unknown) => ({
          resolved: false as const,
          code: (caught as { code?: string }).code,
        }),
      );
    console.warn("Prisma findFirst({ id: 'not-a-uuid' }):", JSON.stringify(raw));
    // either Prisma raises (the usual P2023) or matches nothing: both are why the repository guards the id first
    expect(raw.resolved ? raw.row === null : typeof raw.code === "string").toBe(true);
    await prisma.$disconnect();
  });

  it("reloads equal-timestamp attempts in sequence order whatever order the rows were written in, and appends cleanly afterwards", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = keyedReturn(crypto.randomUUID(), `key-${ids.generate()}`, clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    let loaded = (await repository.findById(rr.id.toString(), tenantId))!;
    loaded.approve(ids.generate(), clock.now());
    loaded.generateRma(`RMA-${ids.generate()}`, ids.generate(), clock.now());
    loaded.markReceived({ actorId: staff }, ids.generate(), clock.now());
    const rows = ReturnRequestMapper.toAttemptRows(loaded, tenantId);
    // the clock is fixed, so every occurred_at is equal; write the attempt rows in a shuffled order
    await unitOfWork.run(async (tx) => {
      await repository.save(loaded, tenantId, tx);
      await tx.returnAttempt.deleteMany({ where: { returnId: rr.id.toString(), tenantId } });
      await tx.returnAttempt.createMany({ data: [rows[2]!, rows[0]!, rows[1]!] });
    });
    loaded = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(loaded.attempts.map((a) => a.kind)).toEqual(["approval", "rma", "receive"]);

    loaded.recordInspection(
      {
        itemRef: loaded.items[0]!.orderItemRef,
        passed: true,
        confirmedQuantity: 1,
        actorId: staff,
      },
      ids.generate(),
      clock.now(),
    );
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));
    const final = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(final.attempts.map((a) => a.kind)).toEqual(["approval", "rma", "receive", "inspection"]);
    await prisma.$disconnect();
  });

  // --- T2b storage: receipt evidence, inspection evidence, rejection --------------------------------

  it("persists the manual receipt and the inspection actor, confirmed quantity, note and time through resolution and close", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const { id, line } = await receivedReturn(repository, unitOfWork);

    let loaded = (await repository.findById(id, tenantId))!;
    expect(loaded.receipt?.toStored()).toMatchObject({
      kind: "manual_receipt",
      actorId: staff,
      note: "box intact",
    });
    const at = new Date("2026-08-14T01:00:00.000Z");
    const outcome = loaded.recordInspection(
      { itemRef: line, passed: false, confirmedQuantity: 1, actorId: staff, note: "cracked" },
      ids.generate(),
      at,
    );
    expect(outcome.completed).toBe(true);
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    loaded = (await repository.findById(id, tenantId))!;
    loaded.acceptItems(
      [{ orderItemRef: line, disposition: unwrap(ReturnDisposition.create("discard")) }],
      ids.generate(),
      clock.now(),
    );
    loaded.decideResolution(
      unwrap(RefundDecision.create("replacement")),
      ids.generate(),
      clock.now(),
    );
    loaded.close(ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const final = (await repository.findById(id, tenantId))!;
    expect(final.status.value).toBe("closed");
    expect(final.receipt?.actorId).toBe(staff);
    const entry = final.inspections[0]!;
    expect([entry.actorId, entry.confirmedQuantity, entry.passed, entry.note]).toEqual([
      staff,
      1,
      false,
      "cracked",
    ]);
    expect(entry.occurredAt).toEqual(at);
    const raw = await prisma.returnRequest.findFirst({ where: { id, tenantId } });
    expect(raw?.receiptEvidence).toMatchObject({ kind: "manual_receipt", actorId: staff });
    expect(raw?.inspections).toMatchObject([
      { actorId: staff, confirmedQuantity: 1, passed: false, note: "cracked" },
    ]);
    await prisma.$disconnect();
  });

  it("re-attests a legacy receipt and a legacy inspection: the manual receipt replaces the legacy one, the legacy inspection entry is kept beside the attested one", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const { id, line } = await receivedReturn(repository, unitOfWork);
    // what the pre-wave code stored: a legacy staff receipt and an inspection without actor or quantity
    await prisma.returnRequest.updateMany({
      where: { id, tenantId },
      data: {
        receiptEvidence: {
          kind: "legacy_staff_receipt",
          actorId: staff,
          at: clock.now().toISOString(),
          source: "warehouse-1",
          callbackId: "cb-1",
        },
        inspections: [
          {
            id: ids.generate(),
            itemRef: line,
            passed: true,
            note: "old",
            occurredAt: clock.now().toISOString(),
          },
        ],
      },
    });

    const loaded = (await repository.findById(id, tenantId))!;
    expect(loaded.receipt?.kind).toBe("legacy_staff_receipt");
    expect(loaded.inspectionCoverage().lines[0]?.state).toBe("legacy");
    const later = new Date("2026-08-14T02:00:00.000Z");
    expect(loaded.markReceived({ actorId: staff }, ids.generate(), later)).toBe("reattested");
    const outcome = loaded.recordInspection(
      { itemRef: line, passed: true, confirmedQuantity: 1, actorId: staff },
      ids.generate(),
      later,
    );
    expect(outcome).toEqual({ changed: true, completed: true });
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const back = (await repository.findById(id, tenantId))!;
    expect(back.status.value).toBe("inspection_completed");
    expect(back.receipt?.toStored()).toMatchObject({
      kind: "manual_receipt",
      attestedFor: "legacy_state",
      at: later.toISOString(),
    });
    expect(back.inspections).toHaveLength(2);
    expect(back.inspections[0]?.note).toBe("old");
    expect(back.inspections[0]?.actorId).toBeUndefined();
    expect(back.inspections[1]?.confirmedQuantity).toBe(1);
    await prisma.$disconnect();
  });

  it("persists the rejection (decision.reject: actor, time, note) with the version CAS", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const { id, line } = await receivedReturn(repository, unitOfWork);
    const loaded = (await repository.findById(id, tenantId))!;
    loaded.recordInspection(
      { itemRef: line, passed: true, confirmedQuantity: 1, actorId: staff },
      ids.generate(),
      clock.now(),
    );
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));

    const copyA = (await repository.findById(id, tenantId))!;
    const copyB = (await repository.findById(id, tenantId))!;
    copyA.rejectItems("damaged beyond repair", ids.generate(), clock.now(), staff);
    copyB.rejectItems("another reason", ids.generate(), clock.now(), staff);
    await unitOfWork.run((tx) => repository.save(copyA, tenantId, tx));
    await expect(
      unitOfWork.run((tx) => repository.save(copyB, tenantId, tx)),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    const back = (await repository.findById(id, tenantId))!;
    expect(back.status.value).toBe("items_rejected");
    expect(back.rejection?.actorId).toBe(staff);
    expect(back.rejection?.note).toBe("damaged beyond repair");
    const raw = await prisma.returnRequest.findFirst({ where: { id, tenantId } });
    expect(raw?.decision).toEqual({
      reject: {
        actorId: staff,
        decidedAt: clock.now().toISOString(),
        note: "damaged beyond repair",
      },
    });
    // the receipt recorded earlier is untouched by the rejection
    expect(back.receipt?.kind).toBe("manual_receipt");
    await prisma.$disconnect();
  });

  it("reads nested attempts tenant-scoped: another tenant's attempt row under this return is never loaded", async () => {
    const { prisma, repository, unitOfWork } = wire();
    const rr = keyedReturn(crypto.randomUUID(), `key-${ids.generate()}`, clock.now());
    await unitOfWork.run((tx) => repository.save(rr, tenantId, tx));
    const loaded = (await repository.findById(rr.id.toString(), tenantId))!;
    loaded.approve(ids.generate(), clock.now());
    await unitOfWork.run((tx) => repository.save(loaded, tenantId, tx));
    await prisma.returnAttempt.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: `${tenantId}-intruder`,
        returnId: rr.id.toString(),
        kind: "accept",
        outcome: "succeeded",
        occurredAt: clock.now(),
      },
    });
    const reread = (await repository.findById(rr.id.toString(), tenantId))!;
    expect(reread.attempts.map((a) => a.kind)).toEqual(["approval"]);
    expect(
      (await repository.listByOrder(rr.orderRef, tenantId))[0]?.attempts.map((a) => a.kind),
    ).toEqual(["approval"]);
    await prisma.$disconnect();
  });
});
