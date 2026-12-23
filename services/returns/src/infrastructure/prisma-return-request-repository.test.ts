import { describe, expect, it, vi } from "vitest";
import type { Database, TransactionClient } from "@platform/db";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { attemptIdFor, ReturnRequest } from "../domain/return-request";
import { AcceptDecision } from "../domain/value-objects/accept-decision";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnSubmission } from "../domain/value-objects/return-submission";
import {
  isSubmissionKeyCollision,
  PrismaReturnRequestRepository,
  SUBMISSION_KEY_INDEX,
} from "./prisma-return-request-repository";
import { ReturnRequestMapper, type ReturnRequestRow } from "./return-request.mapper";

const TENANT = "tenant-a";
const RETURN_ID = "00000000-0000-4000-8000-000000000001";
const LINE = "00000000-0000-4000-8000-0000000000a1";
const ORDER = "00000000-0000-4000-8000-0000000000f1";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const DIGEST = "c".repeat(64);
const RECEIPT = {
  kind: "manual_receipt",
  actorId: "00000000-0000-4000-8000-0000000000b1",
  at: "2026-12-01T09:00:00.000Z",
  note: "box intact",
};

function ok<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid value object");
  return result.value;
}

function aggregate(options: { key?: string } = {}): ReturnRequest {
  const item = ReturnItem.create(
    UniqueEntityId.from(LINE),
    LINE,
    ok(ProductRef.create("product-1")),
    1,
    ok(ReturnReason.create("defective")),
    undefined,
    "variant-1",
  );
  const submission =
    options.key === undefined ? undefined : ok(ReturnSubmission.create(options.key, DIGEST));
  return ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, [item], {
    createdAt: T0,
    submission,
  });
}

type Row = Record<string, unknown>;

/** The row the repository would have stored for `rr`, as the mapper reads it back. */
function persisted(rr: ReturnRequest, overrides: Partial<ReturnRequestRow> = {}): ReturnRequestRow {
  return {
    ...ReturnRequestMapper.toRow(rr, TENANT),
    createdAt: T0,
    ...overrides,
  } as unknown as ReturnRequestRow;
}

function storedRow(overrides: Row = {}): Row {
  return {
    id: RETURN_ID,
    tenantId: TENANT,
    orderRef: ORDER,
    items: [
      { orderItemRef: LINE, productRef: "product-1", quantity: 1, reason: { code: "defective" } },
    ],
    status: "requested",
    approval: {},
    rmaNumber: null,
    inspections: [],
    refundDecision: {},
    submissionKey: null,
    submissionDigest: null,
    decision: {},
    receiptEvidence: {},
    version: 1,
    createdAt: T0,
    updatedAt: T0,
    attempts: [],
    ...overrides,
  };
}

function setup(options: { rows?: Row[]; ids?: string[]; updateCount?: number } = {}) {
  const rows = options.rows ?? [];
  const client = {
    returnRequest: {
      create: vi.fn(async () => undefined),
      updateMany: vi.fn(async () => ({ count: options.updateCount ?? 1 })),
      findFirst: vi.fn(async () => rows[0] ?? null),
      findMany: vi.fn(async () => rows),
    },
    returnAttempt: { createMany: vi.fn(async () => ({ count: 0 })) },
    $queryRaw: vi.fn(async () => (options.ids ?? []).map((id) => ({ id }))),
    $executeRaw: vi.fn(async () => 0),
  };
  const prisma = { $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(client)) };
  const outbox = { write: vi.fn(async () => undefined) };
  const repo = new PrismaReturnRequestRepository({
    prisma: prisma as unknown as Database,
    outbox: outbox as unknown as OutboxWriter<TransactionClient>,
    context: {} as EventContext,
  });
  return { repo, client: client as unknown as TransactionClient & typeof client, prisma, outbox };
}

describe("PrismaReturnRequestRepository (unit, fake client)", () => {
  it("round-trips a decision through the fake Prisma update and refuses malformed rows in tolerant lists", async () => {
    expect.hasAssertions();
    const decision = AcceptDecision.create(
      "staff",
      T0,
      [{ orderItemRef: LINE, disposition: "discard", itemId: null }],
      [
        {
          orderItemRef: LINE,
          disposition: "discard",
          requestedQuantity: 1,
          appliedQuantity: 0,
          outcome: "no_stock_effect",
          itemId: null,
          warehouseId: null,
        },
      ],
    );
    const { repo, client } = setup({
      ids: [RETURN_ID],
      rows: [
        storedRow({
          status: "items_accepted",
          items: [
            {
              orderItemRef: LINE,
              productRef: "product-1",
              quantity: 1,
              reason: { code: "defective" },
              disposition: "discard",
            },
          ],
          decision: { accept: decision.toStored() },
        }),
      ],
    });
    const loaded = await repo.findById(RETURN_ID, TENANT, client);
    expect(loaded?.acceptDecision?.intentDigest).toBe(decision.intentDigest);
    if (loaded === null) throw new Error("missing");
    await repo.save(loaded, TENANT, client);
    const args = client.returnRequest.updateMany.mock.calls[0] as unknown as [{ data: Row }];
    expect(args[0].data["decision"]).toEqual({ accept: decision.toStored() });
    const corrupt = setup({ ids: [RETURN_ID], rows: [storedRow({ decision: { accept: {} } })] });
    expect(
      (await corrupt.repo.listByOrderTolerant(ORDER, TENANT, corrupt.client)).unreadable,
    ).toEqual([{ returnId: RETURN_ID, orderRef: ORDER }]);
  });
  it("lists an accept whose digest is valid but whose evidence contradicts the return as unreadable", async () => {
    expect.hasAssertions();
    const decision = AcceptDecision.create(
      "staff",
      T0,
      [{ orderItemRef: LINE, disposition: "discard", itemId: null }],
      [
        {
          orderItemRef: LINE,
          disposition: "discard",
          requestedQuantity: 2,
          appliedQuantity: 0,
          outcome: "no_stock_effect",
          itemId: null,
          warehouseId: null,
        },
      ],
    );
    const item = {
      orderItemRef: LINE,
      productRef: "product-1",
      quantity: 1,
      reason: { code: "defective" },
      disposition: "discard",
    };
    for (const status of ["items_accepted", "inspection_completed"]) {
      const { repo, client } = setup({
        ids: [RETURN_ID],
        rows: [storedRow({ status, items: [item], decision: { accept: decision.toStored() } })],
      });
      const listing = await repo.listByOrderTolerant(ORDER, TENANT, client);
      expect(listing.returns).toEqual([]);
      expect(listing.unreadable).toEqual([{ returnId: RETURN_ID, orderRef: ORDER }]);
    }
  });
  it("create writes the four storage columns, createdAt and the items with their variantRef", async () => {
    expect.hasAssertions();
    const { repo, client, outbox } = setup();
    await repo.save(aggregate({ key: "key-1" }), TENANT, client);
    const call = client.returnRequest.create.mock.calls[0] as unknown as [{ data: Row }];
    const data = call[0].data;
    expect(data).toMatchObject({
      id: RETURN_ID,
      tenantId: TENANT,
      orderRef: ORDER,
      submissionKey: "key-1",
      submissionDigest: DIGEST,
      decision: {},
      receiptEvidence: {},
      createdAt: T0,
      version: 1,
    });
    expect((data["items"] as Row[])[0]).toMatchObject({
      orderItemRef: LINE,
      variantRef: "variant-1",
    });
    expect(outbox.write).toHaveBeenCalledTimes(1);
  });

  it("an unkeyed create stores a null key/digest pair and omits createdAt so the column default applies", async () => {
    expect.hasAssertions();
    const { repo, client } = setup();
    const rr = ReturnRequest.create(UniqueEntityId.from(RETURN_ID), ORDER, aggregate().items);
    await repo.save(rr, TENANT, client);
    const data = (client.returnRequest.create.mock.calls[0] as unknown as [{ data: Row }])[0].data;
    expect([data["submissionKey"], data["submissionDigest"]]).toEqual([null, null]);
    expect(data["createdAt"]).toBeUndefined();
  });

  it("update writes items (dispositions), decision and receipt_evidence under the version CAS and never the immutable columns", async () => {
    expect.hasAssertions();
    const { repo, client } = setup();
    const base = ReturnRequestMapper.toDomain(
      persisted(aggregate({ key: "key-1" }), {
        decision: { v: 1, marker: "d" },
        receiptEvidence: RECEIPT,
        version: 4,
      }),
    );
    base.approve("evt-1", T0);
    await repo.save(base, TENANT, client);
    const call = client.returnRequest.updateMany.mock.calls[0] as unknown as [
      { where: Row; data: Row },
    ];
    expect(call[0].where).toEqual({ id: RETURN_ID, tenantId: TENANT, version: 4 });
    expect(Object.keys(call[0].data).sort()).toEqual(
      [
        "approval",
        "decision",
        "inspections",
        "items",
        "receiptEvidence",
        "refundDecision",
        "rmaNumber",
        "status",
        "version",
      ].sort(),
    );
    expect(call[0].data["decision"]).toEqual({ v: 1, marker: "d" });
    expect(call[0].data["receiptEvidence"]).toEqual(RECEIPT);
    expect((call[0].data["items"] as Row[])[0]).toMatchObject({ variantRef: "variant-1" });
    expect(call[0].data["version"]).toEqual({ increment: 1 });
  });

  it("an update that matches no row at the expected version is a ConcurrencyError", async () => {
    expect.hasAssertions();
    const { repo, client } = setup({ updateCount: 0 });
    const loaded = ReturnRequestMapper.toDomain(persisted(aggregate(), { version: 2 }));
    await expect(repo.save(loaded, TENANT, client)).rejects.toBeInstanceOf(ConcurrencyError);
  });

  it("a P2002 on the submission-key index of a keyed create becomes a retryable ConcurrencyError, whichever way Prisma reports the target", async () => {
    expect.hasAssertions();
    for (const error of [
      Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { target: SUBMISSION_KEY_INDEX },
      }),
      Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { target: ["tenant_id", "submission_key"] },
      }),
      Object.assign(
        new Error(`Unique constraint failed on the constraint: \`${SUBMISSION_KEY_INDEX}\``),
        { code: "P2002" },
      ),
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    ]) {
      const { repo, client } = setup();
      client.returnRequest.create.mockRejectedValueOnce(error);
      await expect(repo.save(aggregate({ key: "key-1" }), TENANT, client)).rejects.toBeInstanceOf(
        ConcurrencyError,
      );
      expect(client.returnAttempt.createMany).not.toHaveBeenCalled();
    }
  });

  it("other failures are never mistaken for the key collision: a primary-key P2002, an unkeyed P2002 and a non-Prisma error propagate as they are", async () => {
    expect.hasAssertions();
    const pkey = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: "return_requests_pkey" },
    });
    const idTarget = Object.assign(new Error("Unique constraint failed"), {
      code: "P2002",
      meta: { target: ["id"] },
    });
    const plain = new Error("connection reset");
    for (const [error, keyed] of [
      [pkey, true],
      [idTarget, true],
      [plain, true],
      [Object.assign(new Error("x"), { code: "P2002" }), false],
    ] as const) {
      const { repo, client } = setup();
      client.returnRequest.create.mockRejectedValueOnce(error);
      await expect(
        repo.save(aggregate(keyed ? { key: "key-1" } : {}), TENANT, client),
      ).rejects.toBe(error);
    }
  });

  it("isSubmissionKeyCollision handles string/array/absent targets and non-error values", () => {
    expect.hasAssertions();
    expect(isSubmissionKeyCollision(null, true)).toBe(false);
    expect(isSubmissionKeyCollision("P2002", true)).toBe(false);
    expect(isSubmissionKeyCollision({ code: "P2003" }, true)).toBe(false);
    expect(isSubmissionKeyCollision({ code: "P2002", meta: { target: 5 } }, true)).toBe(true);
    expect(isSubmissionKeyCollision({ code: "P2002", meta: "x" }, false)).toBe(false);
    expect(
      isSubmissionKeyCollision({ code: "P2002", meta: { target: "submission_key" } }, false),
    ).toBe(true);
  });

  it("save requires the unit of work's transaction client", async () => {
    expect.hasAssertions();
    const { repo } = setup();
    await expect(repo.save(aggregate(), TENANT)).rejects.toThrow(
      /requires the unit of work's transaction client/,
    );
    await expect(repo.save(aggregate(), TENANT, null)).rejects.toThrow(/requires/);
  });

  it("findById answers null for a non-UUID id WITHOUT querying (Prisma would raise on a @db.Uuid column)", async () => {
    expect.hasAssertions();
    const { repo, client, prisma } = setup({ rows: [storedRow()] });
    expect(await repo.findById("not-a-uuid", TENANT, client)).toBeNull();
    expect(await repo.findById("", TENANT)).toBeNull();
    expect(client.returnRequest.findFirst).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect((await repo.findById(RETURN_ID.toUpperCase(), TENANT, client))?.id.toString()).toBe(
      RETURN_ID,
    );
  });

  it("findById and findBySubmissionKey predicate the tenant on the row AND on the nested attempts", async () => {
    expect.hasAssertions();
    const { repo, client } = setup({ rows: [storedRow()] });
    await repo.findById(RETURN_ID, TENANT, client);
    await repo.findBySubmissionKey("key-1", TENANT, client);
    const [byId, byKey] = client.returnRequest.findFirst.mock.calls as unknown as [
      [{ where: Row; include: { attempts: { where: Row } } }],
      [{ where: Row; include: { attempts: { where: Row } } }],
    ];
    expect(byId[0].where).toEqual({ id: RETURN_ID, tenantId: TENANT });
    expect(byKey[0].where).toEqual({ tenantId: TENANT, submissionKey: "key-1" });
    expect(byId[0].include.attempts.where).toEqual({ tenantId: TENANT });
    expect(byKey[0].include.attempts.where).toEqual({ tenantId: TENANT });
  });

  it("without a caller tx the read runs in a tenant-scoped transaction (set_config first)", async () => {
    expect.hasAssertions();
    const { repo, client, prisma } = setup({ rows: [storedRow()] });
    expect(await repo.findBySubmissionKey("key-1", TENANT)).not.toBeNull();
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(client.$executeRaw).toHaveBeenCalledTimes(1);
    expect(await repo.findBySubmissionKey("missing", TENANT)).not.toBeNull(); // the fake always answers its first row
  });

  it("reorders attempt rows the database returned in an arbitrary order (equal timestamps) on reload", async () => {
    expect.hasAssertions();
    const attempt = (index: number, kind: string): Row => ({
      id: attemptIdFor(RETURN_ID, index),
      tenantId: TENANT,
      returnId: RETURN_ID,
      kind,
      outcome: "succeeded",
      reference: null,
      occurredAt: T0,
    });
    const { repo, client } = setup({
      rows: [
        storedRow({
          status: "package_received",
          attempts: [attempt(2, "receive"), attempt(0, "approval"), attempt(1, "rma")],
        }),
      ],
    });
    const loaded = await repo.findById(RETURN_ID, TENANT, client);
    expect(loaded?.attempts.map((a) => a.kind)).toEqual(["approval", "rma", "receive"]);
    // and the next attempt continues the recovered sequence, with an id that collides with none
    loaded?.recordInspection(
      { itemRef: LINE, passed: true, confirmedQuantity: 1, actorId: "staff-1" },
      "evt-9",
      T0,
    );
    expect(loaded?.attempts.map((a) => a.id.toString())).toEqual([
      attemptIdFor(RETURN_ID, 0),
      attemptIdFor(RETURN_ID, 1),
      attemptIdFor(RETURN_ID, 2),
      attemptIdFor(RETURN_ID, 3),
    ]);
  });

  it("listByOrder: one raw id read keyed by tenant and the trimmed lowercased ref, then a tenant-predicated findMany ordered createdAt, id", async () => {
    expect.hasAssertions();
    const { repo, client } = setup({
      ids: [RETURN_ID],
      rows: [storedRow()],
    });
    const list = await repo.listByOrder("  0000000A-0000-4000-8000-0000000000F1\n", TENANT, client);
    expect(list.map((r) => r.id.toString())).toEqual([RETURN_ID]);
    const raw = client.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(raw.slice(1)).toEqual([TENANT, "0000000a-0000-4000-8000-0000000000f1"]);
    expect(raw[0].join("?")).toContain('"tenant_id" = ?');
    expect(raw[0].join("?")).toContain('lower(btrim("order_ref")) = ?');
    expect(raw[0].join("?")).not.toContain("LIMIT 1");
    const many = client.returnRequest.findMany.mock.calls[0] as unknown as [
      { where: Row; orderBy: Row[]; include: { attempts: { where: Row } } },
    ];
    expect(many[0].where).toEqual({ tenantId: TENANT, id: { in: [RETURN_ID] } });
    expect(many[0].orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(many[0].include.attempts.where).toEqual({ tenantId: TENANT });
  });

  it("a row that cannot hydrate is NAMED by the tolerant list (stored id + order ref, no guessed facts) and makes the strict reads throw", async () => {
    expect.hasAssertions();
    const corrupt = storedRow({
      id: "00000000-0000-4000-8000-000000000009",
      orderRef: "ORDER-X",
      items: [{ productRef: "" }],
    });
    const { repo, client } = setup({
      ids: [RETURN_ID, "00000000-0000-4000-8000-000000000009"],
      rows: [storedRow(), corrupt],
    });
    const listing = await repo.listByOrderTolerant(ORDER, TENANT, client);
    expect(listing.returns.map((r) => r.id.toString())).toEqual([RETURN_ID]);
    expect(listing.unreadable).toEqual([
      { returnId: "00000000-0000-4000-8000-000000000009", orderRef: "ORDER-X" },
    ]);
    await expect(repo.listByOrder(ORDER, TENANT, client)).rejects.toThrow(/Corrupt return row/);
    await expect(repo.findByOrderRef(ORDER, TENANT, client)).rejects.toThrow(/Corrupt return row/);
  });

  it("listByOrder answers [] without a second query when no row matches, and for a blank ref without any query", async () => {
    expect.hasAssertions();
    const { repo, client } = setup({ ids: [] });
    expect(await repo.listByOrder("some-order", TENANT, client)).toEqual([]);
    expect(client.returnRequest.findMany).not.toHaveBeenCalled();
    client.$queryRaw.mockClear();
    expect(await repo.listByOrder("   ", TENANT, client)).toEqual([]);
    expect(await repo.findByOrderRef("", TENANT, client)).toBeNull();
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it("findByOrderRef selects only the NEWEST id (created_at desc, id desc, limit 1) and returns it", async () => {
    expect.hasAssertions();
    const { repo, client } = setup({ ids: [RETURN_ID], rows: [storedRow()] });
    const newest = await repo.findByOrderRef(ORDER, TENANT, client);
    expect(newest?.id.toString()).toBe(RETURN_ID);
    const raw = client.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(raw[0].join("?")).toContain('ORDER BY "created_at" DESC, "id" DESC');
    expect(raw[0].join("?")).toContain("LIMIT 1");
    expect(raw.slice(1)).toEqual([TENANT, ORDER]);
  });

  it("without a caller tx, the list read opens a tenant-scoped transaction too", async () => {
    expect.hasAssertions();
    const { repo, prisma } = setup({ ids: [] });
    expect(await repo.listByOrder("o", TENANT)).toEqual([]);
    expect(await repo.findByOrderRef("o", TENANT)).toBeNull();
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });
});
