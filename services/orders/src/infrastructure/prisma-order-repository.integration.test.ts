import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { Order } from "../domain/order";
import { OrderItem } from "../domain/order-item";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import { derivePaymentStatus, refundTotalsOf } from "../domain/order-statuses";
import { parseTags } from "../domain/order-tags";
import { OrderEventTranslator } from "./order-event-translator";
import {
  ARCHIVED_FIXTURE_KEYS,
  buildListFixture,
  CREATED_ONLY_LIFECYCLE_STATUS,
  ORDER_LIST_CASES,
  REFUND_FIXTURE,
  TAGGED_FIXTURE,
  type ListFixtureKey,
} from "./order-list-fixture";
import { PrismaOrderRepository } from "./prisma-order-repository";

/**
 * REFERENCE integration suite for the Sprint-2.2 Prisma adapters (all contexts follow this
 * pattern). Requires a real PostgreSQL with the initial migration applied:
 *
 *   DATABASE_URL_TEST=postgresql://lumo:lumo@localhost:5432/lumo_test pnpm --filter @platform/orders test
 *
 * HONESTLY GATED: without `DATABASE_URL_TEST` the suite is skipped — never faked. This
 * environment has no database host (PROJECT_STATE), so first execution happens on the first
 * Docker-capable session, before anything builds on the adapters.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

function unwrap<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid VO");
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("PrismaOrderRepository (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-07-05T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire() {
    const prisma = createTestPrismaClient(databaseUrl);
    const outboxStore = new PrismaOutboxStore(prisma);
    const outbox = new OutboxWriter({
      store: outboxStore,
      translator: new OrderEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "orders",
    });
    const tenantId = "tenant-itest";
    const context = rootEventContext(ids);
    const repository = new PrismaOrderRepository({ prisma, outbox, context });
    return { prisma, repository, unitOfWork: new PrismaUnitOfWork(prisma), outboxStore, tenantId };
  }

  function placeOrder(): Order {
    const unitPrice = unwrap(Money.create(1999, "USD"));
    const snapshot = unwrap(ProductSnapshot.create(crypto.randomUUID(), "Toy Wagon", unitPrice));
    const item = OrderItem.create(UniqueEntityId.from(ids.generate()), snapshot, 2);
    return Order.place(
      UniqueEntityId.from(ids.generate()),
      unwrap(OrderNumber.create(`ORD-${ids.generate()}`)),
      crypto.randomUUID(),
      "USD",
      [item],
      unwrap(AddressSnapshot.create("1 Main St", "Town", "12345", "US")),
      ids.generate(),
      clock.now(),
    );
  }

  it("round-trips the aggregate exactly: items, address, derived status, version", async () => {
    const { prisma, repository, unitOfWork, tenantId } = wire();
    const order = placeOrder();

    await unitOfWork.run(async (tx) => repository.save(order, tenantId, tx));
    const loaded = await repository.findById(order.id.toString(), tenantId);

    expect(loaded).not.toBeNull();
    expect(loaded?.status).toBe("placed"); // derived from history rows, never stored
    expect(loaded?.version).toBe(1);
    expect(loaded?.totalAmount().amountMinor).toBe(3998);
    expect(loaded?.items).toHaveLength(1);
    expect(loaded?.shippingAddress.city).toBe("Town");
    await prisma.$disconnect();
  });

  it("writes the outbox row in the SAME transaction as the aggregate", async () => {
    const { prisma, repository, unitOfWork, outboxStore, tenantId } = wire();
    const order = placeOrder();

    await unitOfWork.run(async (tx) => repository.save(order, tenantId, tx));
    const pending = await outboxStore.fetchPending(100);

    expect(pending.some((entry) => entry.key === order.id.toString())).toBe(true);
    await prisma.$disconnect();
  });

  it("rejects a stale write with ConcurrencyError (no retry, no silent overwrite)", async () => {
    const { prisma, repository, unitOfWork, tenantId } = wire();
    const order = placeOrder();
    await unitOfWork.run(async (tx) => repository.save(order, tenantId, tx));

    const first = await repository.findById(order.id.toString(), tenantId);
    const second = await repository.findById(order.id.toString(), tenantId);
    if (first === null || second === null) throw new Error("setup failed");
    first.markPaid(crypto.randomUUID(), ids.generate(), clock.now());
    second.markPaid(crypto.randomUUID(), ids.generate(), clock.now());

    await unitOfWork.run(async (tx) => repository.save(first, tenantId, tx));
    await expect(
      unitOfWork.run(async (tx) => repository.save(second, tenantId, tx)),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    await prisma.$disconnect();
  });

  describe("list", () => {
    // `crypto.randomUUID()` (v4, random) is fine for the tests above, which never depend on
    // ordering — but `list()` sorts on `id`, relying on real ids being UUIDv7 (time-ordered,
    // D-022). This monotonic generator reproduces that property so "most recent first" is
    // actually verifiable against a real database, scoped to this block only.
    //
    // Phase A.20 (Task 9): the id/tenant prefix used to be the literal constant
    // `00000000-0000-7000-8000-`, so every test run wrote the identical rows — against the
    // in-memory repository (pre-A.19) that was harmless, but against a real, persistent database
    // it means a second run collides with the first: "returns an empty page for a tenant with no
    // orders" starts failing (the deterministic tenant already has leftover orders) and "pages
    // most-recently-placed first" fails on a primary-key unique-constraint violation. A random
    // per-suite-run prefix keeps ids unique across runs while ids generated *within* one run stay
    // monotonically increasing (only the trailing counter changes), which is all the ordering
    // assertion actually needs.
    function monotonicIds(): IdGenerator {
      const runPrefix = crypto.randomUUID().slice(0, 8);
      let n = 0;
      return {
        generate: () => `${runPrefix}-0000-7000-8000-${(n++).toString().padStart(12, "0")}`,
      };
    }

    function wireList(ids: IdGenerator) {
      const prisma = createTestPrismaClient(databaseUrl);
      const outbox = new OutboxWriter({
        store: new PrismaOutboxStore(prisma),
        translator: new OrderEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock,
        producer: "orders",
      });
      const tenantId = `tenant-list-itest-${ids.generate()}`;
      const context = rootEventContext(ids);
      const repository = new PrismaOrderRepository({ prisma, outbox, context });
      return { prisma, repository, unitOfWork: new PrismaUnitOfWork(prisma), tenantId, ids };
    }

    function placeOrderWith(ids: IdGenerator): Order {
      const unitPrice = unwrap(Money.create(1999, "USD"));
      const snapshot = unwrap(ProductSnapshot.create(ids.generate(), "Toy Wagon", unitPrice));
      const item = OrderItem.create(UniqueEntityId.from(ids.generate()), snapshot, 1);
      return Order.place(
        UniqueEntityId.from(ids.generate()),
        unwrap(OrderNumber.create(`ORD-${ids.generate()}`)),
        "customer-1",
        "USD",
        [item],
        unwrap(AddressSnapshot.create("1 Main St", "Town", "12345", "US")),
        ids.generate(),
        clock.now(),
      );
    }

    it("returns an empty page for a tenant with no orders", async () => {
      const { prisma, repository, tenantId } = wireList(monotonicIds());
      const page = await repository.list({}, tenantId);
      expect(page).toEqual({ items: [], pageInfo: { hasNextPage: false, endCursor: null } });
      await prisma.$disconnect();
    });

    it("pages most-recently-placed first and is tenant-scoped", async () => {
      const ids = monotonicIds();
      const { prisma, repository, unitOfWork, tenantId } = wireList(ids);
      const first = placeOrderWith(ids);
      await unitOfWork.run((tx) => repository.save(first, tenantId, tx));
      const second = placeOrderWith(ids);
      await unitOfWork.run((tx) => repository.save(second, tenantId, tx));
      const third = placeOrderWith(ids);
      await unitOfWork.run((tx) => repository.save(third, tenantId, tx));

      const page1 = await repository.list({ first: 2 }, tenantId);
      expect(page1.items.map((o) => o.id.toString())).toEqual([
        third.id.toString(),
        second.id.toString(),
      ]);
      expect(page1.pageInfo.hasNextPage).toBe(true);
      expect(page1.pageInfo.endCursor).not.toBeNull();

      const page2 = await repository.list(
        {
          first: 2,
          after: page1.pageInfo.endCursor ?? undefined,
        },
        tenantId,
      );
      expect(page2.items.map((o) => o.id.toString())).toEqual([first.id.toString()]);
      expect(page2.pageInfo.hasNextPage).toBe(false);
      await prisma.$disconnect();
    });
  });
});

describe.runIf(Boolean(databaseUrl))(
  "PrismaOrderRepository list views (integration, shared cases — order operations Part 1)",
  () => {
    const runPrefix = crypto.randomUUID().slice(0, 8);
    let n = 0;
    const nextId = () => `${runPrefix}-0000-7000-8000-${(n++).toString().padStart(12, "0")}`;
    const tenantId = `tenant-views-${runPrefix}`;
    const fixture = buildListFixture(nextId);
    const idOf = (key: ListFixtureKey) => {
      const found = fixture.find((entry) => entry.key === key);
      if (found === undefined) throw new Error(`no fixture order ${key}`);
      return found.order.id.toString();
    };
    const keyOf = (id: string) => fixture.find((entry) => entry.order.id.toString() === id)?.key;
    let prisma: ReturnType<typeof createTestPrismaClient>;
    let repository: PrismaOrderRepository;

    beforeAll(async () => {
      prisma = createTestPrismaClient(databaseUrl);
      repository = new PrismaOrderRepository({
        prisma,
        outbox: new OutboxWriter({
          store: new PrismaOutboxStore(prisma),
          translator: new OrderEventTranslator(),
          serializer: new InMemoryEventSerializer(),
          clock: { now: () => new Date() },
          producer: "orders",
        }),
        context: rootEventContext({ generate: nextId }),
      });
      const unitOfWork = new PrismaUnitOfWork(prisma);
      for (const { order } of fixture) {
        await unitOfWork.run((tx) => repository.save(order, tenantId, tx));
      }
      for (const key of ARCHIVED_FIXTURE_KEYS) {
        await prisma.order.updateMany({
          where: { id: idOf(key), tenantId },
          data: { archivedAt: new Date() },
        });
      }
      for (const [key, tags] of Object.entries(TAGGED_FIXTURE) as [
        ListFixtureKey,
        readonly string[],
      ][]) {
        const parsed = parseTags(tags);
        if (!parsed.ok) throw new Error("fixture tags");
        await prisma.orderTag.createMany({
          data: parsed.value.map((tag) => ({ tenantId, orderId: idOf(key), ...tag })),
        });
      }
      // The order's money record (wave 3b-1a): one completed refund per planned order.
      await prisma.orderRefund.createMany({
        data: (Object.entries(REFUND_FIXTURE) as [ListFixtureKey, number][]).map(
          ([key, amountMinor]) => ({
            id: nextId(),
            tenantId,
            orderId: idOf(key),
            source: "payments_route",
            amountMinor,
            currency: "EGP",
            refundedAt: new Date(),
          }),
        ),
      });
    });

    afterAll(async () => {
      await prisma.orderRefund.deleteMany({ where: { tenantId } });
      await prisma.$disconnect();
    });

    it("another shop's recorded refund never marks this shop's order (tenant-owned id queries)", async () => {
      expect.hasAssertions();
      const other = `${tenantId}-other`;
      await prisma.orderRefund.create({
        data: {
          id: nextId(),
          tenantId: other,
          orderId: idOf("paid"),
          source: "payments_route",
          amountMinor: 100,
          currency: "EGP",
          refundedAt: new Date(),
        },
      });
      try {
        const page = await repository.list(
          { paymentStatus: "partially_refunded", first: 100 },
          tenantId,
        );
        expect(page.items.map((order) => keyOf(order.id.toString())).sort()).toEqual([
          "createdOnlyPartial",
          "partial",
        ]);
      } finally {
        await prisma.orderRefund.deleteMany({ where: { tenantId: other } });
      }
    });

    it("partially_refunded pages correctly through the status-filtered scan too", async () => {
      expect.hasAssertions();
      const page = await repository.list(
        { paymentStatus: "partially_refunded", status: "paid", first: 100 },
        tenantId,
      );
      expect(page.items.map((order) => keyOf(order.id.toString()))).toEqual(["partial"]);
    });

    it("the created-only pair's loaded orders derive partially_refunded / refunded; the control stays pending", async () => {
      expect.hasAssertions();
      const statusOf = async (key: ListFixtureKey) => {
        const order = await repository.findById(idOf(key), tenantId);
        if (order === null) throw new Error(`setup: ${key}`);
        expect(order.history.map((event) => event.type)).not.toContain("paid");
        expect(order.status).toBe(CREATED_ONLY_LIFECYCLE_STATUS);
        expect(order.totalAmount().amountMinor).toBe(10_000);
        return derivePaymentStatus(order.history, refundTotalsOf(order, REFUND_FIXTURE[key] ?? 0));
      };
      expect(await statusOf("createdOnlyPartial")).toBe("partially_refunded");
      expect(await statusOf("createdOnlyFull")).toBe("refunded");
      const control = await repository.findById(idOf("openUnpaid"), tenantId);
      expect(control).not.toBeNull();
      expect(derivePaymentStatus(control?.history ?? [])).toBe("pending");
    });

    for (const listCase of ORDER_LIST_CASES) {
      it(listCase.name, async () => {
        const page = await repository.list({ ...listCase.query(idOf), first: 100 }, tenantId);
        expect(page.items.map((order) => keyOf(order.id.toString())).sort()).toEqual(
          [...listCase.expected].sort(),
        );
      });
    }

    it("save() never clears archived_at", async () => {
      const id = idOf("archivedUnpaid");
      const order = await repository.findById(id, tenantId);
      if (order === null) throw new Error("setup");
      order.transition("payment_requested", nextId(), new Date());
      await new PrismaUnitOfWork(prisma).run((tx) => repository.save(order, tenantId, tx));
      const row = await prisma.order.findFirst({ where: { id, tenantId } });
      expect(row).not.toBeNull();
      expect(row?.archivedAt).not.toBeNull();
    });
  },
);

describe.runIf(Boolean(databaseUrl))("PrismaOrderRepository line discounts (integration)", () => {
  const tenantId = `tenant-line-discounts-${crypto.randomUUID()}`;
  let prisma: ReturnType<typeof createTestPrismaClient>;
  let repository: PrismaOrderRepository;
  let unitOfWork: PrismaUnitOfWork;

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    unitOfWork = new PrismaUnitOfWork(prisma);
    repository = new PrismaOrderRepository({
      prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(prisma),
        translator: new OrderEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock: { now: () => new Date() },
        producer: "orders",
      }),
      context: rootEventContext({ generate: () => crypto.randomUUID() }),
    });
  });

  afterAll(async () => {
    await prisma.orderRefundRequestLine.deleteMany({ where: { tenantId } });
    await prisma.orderRefundRequest.deleteMany({ where: { tenantId } });
    await prisma.$disconnect();
  });

  async function saved(discounts: readonly (number | undefined)[]): Promise<Order> {
    const items = discounts.map((discountMinor) =>
      OrderItem.create(
        UniqueEntityId.from(crypto.randomUUID()),
        unwrap(
          ProductSnapshot.create(
            crypto.randomUUID(),
            "Toy Wagon",
            unwrap(Money.create(1999, "USD")),
          ),
        ),
        2,
        undefined,
        discountMinor,
      ),
    );
    const order = Order.place(
      UniqueEntityId.from(crypto.randomUUID()),
      unwrap(OrderNumber.create(`ORD-${crypto.randomUUID()}`)),
      crypto.randomUUID(),
      "USD",
      items,
      unwrap(AddressSnapshot.create("1 Main St", "Town", "12345", "US")),
      crypto.randomUUID(),
      new Date(),
    );
    await unitOfWork.run((tx) => repository.save(order, tenantId, tx));
    return order;
  }

  const byId = (order: Order) =>
    new Map(order.items.map((item) => [item.id.toString(), item.discountMinor]));
  const read = async (order: Order) => {
    const found = await repository.findById(order.id.toString(), tenantId);
    if (found === null) throw new Error("setup");
    return found;
  };

  it("keeps each line's discount through reads, a second save and a recorded refund", async () => {
    const order = await saved([500, 0, undefined]);
    const expected = new Map(
      order.items.map((item, index) => [item.id.toString(), [500, 0, undefined][index]]),
    );
    const first = await read(order);
    expect(byId(first)).toEqual(expected);
    const listed = await repository.list({ first: 100 }, tenantId);
    const inList = listed.items.find((one) => one.id.toString() === order.id.toString());
    if (inList === undefined) throw new Error("setup");
    expect(byId(inList)).toEqual(expected);

    first.markPaid(crypto.randomUUID(), crypto.randomUUID(), new Date());
    await unitOfWork.run((tx) => repository.save(first, tenantId, tx));
    expect(byId(await read(order))).toEqual(expected);

    const lineId = order.items[0]?.id.toString() ?? "";
    await prisma.orderRefundRequest.create({
      data: {
        id: crypto.randomUUID(),
        tenantId,
        orderId: order.id.toString(),
        refundKey: crypto.randomUUID(),
        state: "done",
        currency: "USD",
        amountMinor: 1,
        shippingMinor: 0,
        notifyCustomer: false,
        actorId: "staff-1",
        createdAt: new Date(),
        settledAt: new Date(),
        lines: {
          create: [{ orderItemId: lineId, source: "unfulfilled", quantity: 1, amountMinor: 1 }],
        },
      },
    });
    const refunded = await read(order);
    expect(byId(refunded)).toEqual(expected);
    expect(refunded.items.find((item) => item.id.toString() === lineId)?.netQuantity).toBe(1);

    expect(await repository.findById(order.id.toString(), `${tenantId}-other`)).toBeNull();
    expect(
      await prisma.orderItem.findMany({
        where: { orderId: order.id.toString(), tenantId: `${tenantId}-other` },
      }),
    ).toEqual([]);
  });

  it.each([
    ["below zero", -1],
    ["above its line", 3999],
  ])("the database refuses a discount %s", async (_name, discountMinor) => {
    await expect(saved([discountMinor])).rejects.toThrow(/order_items_discount_check/);
  });

  it("the database takes a discount of the whole line", async () => {
    const order = await saved([3998]);
    expect((await read(order)).items[0]?.discountMinor).toBe(3998);
  });
});
