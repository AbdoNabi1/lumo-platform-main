import { describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import type { Database, TransactionClient } from "@platform/db";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  InMemoryOutboxStore,
  OutboxWriter,
  rootEventContext,
  type EventContext,
} from "@platform/messaging";
import { ReturnRefusalError } from "../domain/errors";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { InMemoryReturnOrders } from "../infrastructure/in-memory-return-orders";
import { InMemoryReturnRequestRepository } from "../infrastructure/in-memory-return-request-repository";
import { InMemoryTenantScopedUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { PrismaReturnRequestRepository } from "../infrastructure/prisma-return-request-repository";
import { ReturnsEventTranslator } from "../infrastructure/returns-event-translator";
import type { ReturnRequestRow } from "../infrastructure/return-request.mapper";
import { CreateReturnRequest } from "./create-return-request.use-case";
import { ListReturnsByOrder } from "./list-returns-by-order.use-case";
import type { TenantScopedUnitOfWork } from "./ports";

/**
 * Malformed or ambiguous stored history must never FREE capacity nor be silently skipped: driven through BOTH
 * mapper-backed adapters (the in-memory store and the Prisma repository over a fake client that answers by the order
 * ref the use case really asks for), with a valid sibling, through the real list and create use cases.
 */
const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";
const OTHER_ORDER = "00000000-0000-4000-8000-000000000002";
const LINE_1 = "00000000-0000-4000-8000-0000000000a1";
const LINE_2 = "00000000-0000-4000-8000-0000000000a2";
const PRODUCT_1 = "00000000-0000-4000-8000-0000000000b1";
const PRODUCT_2 = "00000000-0000-4000-8000-0000000000b2";
const SIBLING = "00000000-0000-4000-8000-000000000101";
const BAD = "00000000-0000-4000-8000-000000000102";
const T0 = new Date("2026-12-01T10:00:00.000Z");
const clock: Clock = { now: () => new Date("2026-12-10T10:00:00.000Z") };

type Raw = ReturnRequestRow & { tenantId: string; attempts: unknown[]; updatedAt: Date };

function rawRow(
  overrides: Partial<ReturnRequestRow> & { quantity?: number; line?: string } = {},
): Raw {
  const { quantity, line, ...rest } = overrides;
  return {
    id: SIBLING,
    tenantId: TENANT,
    orderRef: ORDER,
    items: [
      {
        orderItemRef: line ?? LINE_1,
        productRef: PRODUCT_1,
        quantity: quantity ?? 1,
        reason: { code: "defective" },
      },
    ],
    status: "requested",
    approval: {},
    rmaNumber: null,
    inspections: [],
    refundDecision: {},
    version: 1,
    createdAt: T0,
    submissionKey: null,
    submissionDigest: null,
    decision: {},
    receiptEvidence: {},
    attempts: [],
    updatedAt: T0,
    ...rest,
  } as Raw;
}

interface Built {
  readonly name: string;
  readonly create: CreateReturnRequest;
  readonly list: ListReturnsByOrder;
  readonly repo: ReturnRequestRepository;
  readonly orders: InMemoryReturnOrders;
  readonly writes: () => number;
  readonly seed: (row: Raw) => void;
}

function build(kind: "in-memory" | "prisma"): Built {
  let n = 0;
  const ids: IdGenerator = {
    generate: () => `00000000-0000-4000-8000-0000000003${String((n += 1)).padStart(2, "0")}`,
  };
  const orders = new InMemoryReturnOrders();
  orders.seed(TENANT, ORDER, [
    { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: null, quantity: 2 },
    { orderItemRef: LINE_2, productRef: PRODUCT_2, variantRef: null, quantity: 2 },
  ]);
  const outbox = new OutboxWriter({
    store: new InMemoryOutboxStore(),
    translator: new ReturnsEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "returns",
  });

  if (kind === "in-memory") {
    const repo = new InMemoryReturnRequestRepository({
      outbox,
      context: rootEventContext(ids),
      now: () => clock.now(),
    });
    const unitOfWork = new InMemoryTenantScopedUnitOfWork();
    let saved = 0;
    const counting = Object.assign(Object.create(repo) as InMemoryReturnRequestRepository, {
      save: (...args: Parameters<InMemoryReturnRequestRepository["save"]>) => {
        saved += 1;
        return repo.save(...args);
      },
    });
    return {
      name: kind,
      create: new CreateReturnRequest({
        returns: counting,
        unitOfWork,
        orders,
        idGenerator: ids,
        clock,
      }),
      list: new ListReturnsByOrder({ returns: counting, unitOfWork, orders }),
      repo: counting,
      orders,
      writes: () => saved,
      seed: (row) => repo.seedRawRow(TENANT, row),
    };
  }

  const rows: Raw[] = [];
  const write = vi.fn(async () => undefined);
  const client = {
    returnRequest: {
      create: write,
      updateMany: write,
      findFirst: vi.fn(async () => null),
      // the fake answers the way the database does: by the ids the use case's own order read selected
      findMany: vi.fn(async (args: { where: { id: { in: string[] } } }) =>
        rows.filter((row) => args.where.id.in.includes(row.id)),
      ),
    },
    returnAttempt: { createMany: write },
    $queryRaw: vi.fn(async (_strings: TemplateStringsArray, tenantId: string, refKey: string) =>
      rows
        .filter((row) => row.tenantId === tenantId && row.orderRef.trim().toLowerCase() === refKey)
        .map((row) => ({ id: row.id })),
    ),
    $executeRaw: vi.fn(async () => 0),
  };
  const repo = new PrismaReturnRequestRepository({
    prisma: {} as Database,
    outbox: { write } as unknown as OutboxWriter<TransactionClient>,
    context: {} as EventContext,
  });
  const unitOfWork: TenantScopedUnitOfWork = { run: (_tenant, work) => work(client) };
  return {
    name: kind,
    create: new CreateReturnRequest({ returns: repo, unitOfWork, orders, idGenerator: ids, clock }),
    list: new ListReturnsByOrder({ returns: repo, unitOfWork, orders }),
    repo,
    orders,
    writes: () => write.mock.calls.length,
    seed: (row) => void rows.push(row),
  };
}

const request = (line: string, quantity: number) => ({
  tenantId: TENANT,
  orderRef: ORDER,
  items: [{ orderItemRef: line, quantity, reasonCode: "defective" }],
});

const MALFORMED: readonly (readonly [string, Partial<ReturnRequestRow>])[] = [
  [
    "a closed return whose approval has no `approved`",
    { status: "closed", approval: { note: "legacy" } as never },
  ],
  [
    "a closed return with a rejection missing its decision time",
    { status: "closed", approval: { approved: false } as never },
  ],
  [
    "a closed return with an IMPOSSIBLE calendar decision time (2026-02-31) that JS would shift to March",
    {
      status: "closed",
      approval: { approved: false, decidedAt: "2026-02-31T10:00:00.000Z" } as never,
    },
  ],
  [
    "a closed return whose decision time is a non-timestamp string",
    { status: "closed", approval: { approved: false, decidedAt: "0" } as never },
  ],
  ["a return with an empty items array", { status: "closed", items: [] as never }],
  ["a return whose items column is not an array", { status: "requested", items: {} as never }],
];

describe.each(["in-memory", "prisma"] as const)(
  "malformed history through the %s adapter",
  (kind) => {
    it.each(MALFORMED)(
      "%s: the plural read survives with the valid sibling, names the row, blocks the order, and no create can take the unit",
      async (_name, overrides) => {
        expect.hasAssertions();
        const h = build(kind);
        h.seed(rawRow());
        h.seed(rawRow({ id: BAD, ...overrides, createdAt: new Date(T0.getTime() + 1000) }));
        // a row of ANOTHER order must not influence this one
        h.seed(rawRow({ id: "00000000-0000-4000-8000-000000000103", orderRef: OTHER_ORDER }));

        const listed = await h.list.execute({ tenantId: TENANT, orderRef: ORDER });
        expect(listed.ok).toBe(true);
        if (!listed.ok) return;
        expect(listed.value.returns.map((r) => r.id.toString())).toEqual([SIBLING]);
        expect(listed.value.unreadable).toEqual([{ returnId: BAD, orderRef: ORDER }]);
        expect(listed.value.blocked?.code).toBe("RETURN_REVIEW_REQUIRED");
        expect(JSON.stringify(listed.value.blocked?.reasons)).toContain("MALFORMED_ROW");
        expect(listed.value.createRefusal).toBeNull();

        for (const line of [LINE_1, LINE_2]) {
          const result = await h.create.execute(request(line, 1));
          expect(result.ok).toBe(false);
          expect(!result.ok && result.error).toBeInstanceOf(ReturnRefusalError);
          expect(
            !result.ok && result.error instanceof ReturnRefusalError && result.error.refusalCode,
          ).toBe("RETURN_REVIEW_REQUIRED");
        }
        expect(h.writes()).toBe(0);
      },
    );

    it("a closed return that only carries an opaque `reject` key keeps consuming its unit: the disputed unit cannot be taken", async () => {
      expect.hasAssertions();
      const h = build(kind);
      h.orders.seed(TENANT, ORDER, [
        { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: null, quantity: 1 },
      ]);
      h.seed(rawRow({ id: BAD, status: "closed", decision: { reject: {} } }));
      const listed = await h.list.execute({ tenantId: TENANT, orderRef: ORDER });
      expect(listed.ok && listed.value.returnable[0]).toMatchObject({ committed: 1, available: 0 });
      const refused = await h.create.execute(request(LINE_1, 1));
      expect(
        !refused.ok && refused.error instanceof ReturnRefusalError && refused.error.refusalCode,
      ).toBe("RETURN_QUANTITY_EXCEEDED");
      expect(h.writes()).toBe(0);
    });

    it("explicit rejection (approved === false with a decision time) still frees the unit, and a valid `{}` approval is an undecided request", async () => {
      expect.hasAssertions();
      const h = build(kind);
      h.orders.seed(TENANT, ORDER, [
        { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: null, quantity: 1 },
      ]);
      h.seed(
        rawRow({
          id: BAD,
          status: "closed",
          approval: { approved: false, decidedAt: T0.toISOString() } as never,
        }),
      );
      const listed = await h.list.execute({ tenantId: TENANT, orderRef: ORDER });
      expect(listed.ok && listed.value.unreadable).toEqual([]);
      expect(listed.ok && listed.value.returnable[0]).toMatchObject({ committed: 0, available: 1 });
      expect((await h.create.execute(request(LINE_1, 1))).ok).toBe(true);
      expect(h.writes()).toBeGreaterThan(0);
    });
  },
);
