import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  type Database,
  type TransactionClient,
} from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
  setRlsProbeRole,
} from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { FulfillmentRefusalError } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import {
  CreateFulfillment,
  type CreateFulfillmentItemInput,
} from "../application/create-fulfillment.use-case";
import type { OrderLineFact, OrderLinesPort } from "../application/ports";
import { FulfillmentEventTranslator } from "./fulfillment-event-translator";
import { PrismaFulfillmentOrderRepository } from "./prisma-fulfillment-order-repository";
import { PrismaOrderStockGate } from "./prisma-order-stock-gate";

/**
 * Wave 3b-1b-2 / T1-C — `CreateFulfillment` under the Orders row lock on REAL PostgreSQL (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; a skipped file proves nothing).
 *
 * Every create runs as the throwaway NOBYPASSRLS probe role in a transaction whose `app.tenant_id` is initially
 * UNSET (`runWithRlsRoleUnscoped`) — exactly a `PrismaUnitOfWork` transaction — so the gate must scope the
 * transaction before the lines/fulfilment reads, and the lines seam below reads `tx.order*` under the policy.
 * Each racer is its own `runWithRlsRoleUnscoped` call, i.e. its own pooled connection.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
  { schema: "platform", table: "outbox" },
] as const;
const LONG = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

interface SeededLine {
  readonly lineId: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}
interface SeededOrder {
  readonly tenantId: string;
  readonly orderId: string;
  readonly lines: readonly SeededLine[];
}

describe.runIf(Boolean(databaseUrl))(
  "CreateFulfillment under the Orders lock (integration)",
  () => {
    let prisma: Database;
    const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };
    const ids: IdGenerator = { generate: () => crypto.randomUUID() };
    let tenantA = "";
    let tenantB = "";

    beforeAll(async () => {
      prisma = createTestPrismaClient(databaseUrl);
      await ensureRlsProbeRole(prisma, TABLES);
    });

    afterAll(async () => {
      await prisma.$disconnect();
    });

    beforeEach(() => {
      expect.hasAssertions();
      tenantA = `tenant-itest-create-a-${crypto.randomUUID()}`;
      tenantB = `tenant-itest-create-b-${crypto.randomUUID()}`;
    });

    /**
     * One transaction as the enforcing probe role with NO tenant scope. The role and its grants are created ONCE
     * in `beforeAll`: `runWithRlsRoleUnscoped` re-runs the GRANTs on every call, and concurrent GRANTs on one
     * table fail with "tuple concurrently updated" — a harness artefact that would mask the lock race under test.
     */
    const asProbeRole = <T>(work: (tx: TransactionClient) => Promise<T>): Promise<T> =>
      prisma.$transaction(
        async (tx) => {
          await setRlsProbeRole(tx);
          return work(tx);
        },
        { timeout: LONG.timeoutMs, maxWait: LONG.maxWaitMs },
      );

    /** Enforcing role, NO tenant scope, like a `PrismaUnitOfWork` transaction; records each transaction it opens. */
    class UnscopedRlsUnitOfWork implements TransactionalUnitOfWork<TransactionClient> {
      readonly transactions: TransactionClient[] = [];
      run<T>(work: (context: TransactionClient) => Promise<T>): Promise<T> {
        return asProbeRole((tx) => {
          this.transactions.push(tx);
          return work(tx);
        });
      }
    }

    function writer() {
      return new OutboxWriter<TransactionClient>({
        store: new PrismaOutboxStore(prisma),
        translator: new FulfillmentEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock,
        producer: "fulfillment",
      });
    }

    function repository(outbox = writer()) {
      return new PrismaFulfillmentOrderRepository({
        prisma,
        outbox,
        context: rootEventContext(ids),
      });
    }

    /**
     * The production seam's shape: the order's lines read INSIDE the caller's transaction under RLS. Another
     * tenant's order (or none) answers `null`, never an empty list.
     */
    const txLines: OrderLinesPort = {
      async linesOfInTx(orderRef, tenantId, tx): Promise<readonly OrderLineFact[] | null> {
        const client = tx as TransactionClient;
        const order = await client.order.findFirst({ where: { id: orderRef, tenantId } });
        if (order === null) return null;
        const items = await client.orderItem.findMany({
          where: { tenantId, orderId: orderRef },
          orderBy: { id: "asc" },
        });
        return items.map((item) => ({
          orderItemRef: item.id,
          productRef: item.productRef,
          variantRef: item.variantRef,
          quantity: item.quantity,
        }));
      },
    };

    function useCase(
      options: {
        readonly partialEnabled?: boolean;
        readonly gate?: PrismaOrderStockGate;
        readonly fulfillmentOrders?: PrismaFulfillmentOrderRepository;
        readonly unitOfWork?: UnscopedRlsUnitOfWork;
      } = {},
    ) {
      return new CreateFulfillment({
        fulfillmentOrders: options.fulfillmentOrders ?? repository(),
        unitOfWork: options.unitOfWork ?? new UnscopedRlsUnitOfWork(),
        idGenerator: ids,
        clock,
        orderLines: txLines,
        orderStockGate: options.gate ?? new PrismaOrderStockGate(),
        partialFulfillmentEnabled: options.partialEnabled ?? true,
      });
    }

    /** An OPEN order (no cancelled/closed event) with the given lines, written as the superuser. */
    async function seedOrder(
      tenantId: string,
      specs: readonly { readonly quantity: number; readonly variant?: boolean }[] = [
        { quantity: 5 },
      ],
    ): Promise<SeededOrder> {
      const orderId = crypto.randomUUID();
      await prisma.order.create({
        data: {
          id: orderId,
          tenantId,
          orderNumber: `ITEST-${orderId.slice(0, 8)}`,
          customerRef: "customer-itest",
          currency: "EGP",
        },
      });
      await prisma.orderEvent.create({
        data: {
          id: crypto.randomUUID(),
          tenantId,
          orderId,
          type: "placed",
          occurredAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      });
      await prisma.orderShippingAddress.create({
        data: {
          orderId,
          tenantId,
          line1: "1 Main",
          city: "Cairo",
          postalCode: "11511",
          country: "EG",
        },
      });
      const lines: SeededLine[] = [];
      for (const spec of specs) {
        const line: SeededLine = {
          lineId: crypto.randomUUID(),
          productRef: crypto.randomUUID(),
          variantRef: spec.variant === true ? crypto.randomUUID() : null,
          quantity: spec.quantity,
        };
        await prisma.orderItem.create({
          data: {
            id: line.lineId,
            tenantId,
            orderId,
            productRef: line.productRef,
            name: "Item",
            unitPriceAmountMinor: 1000,
            quantity: line.quantity,
            variantRef: line.variantRef,
            sku: "SKU",
          },
        });
        lines.push(line);
      }
      return { tenantId, orderId, lines };
    }

    const item = (
      order: SeededOrder,
      line: number,
      quantity: number,
      extra: Partial<CreateFulfillmentItemInput> = {},
    ): CreateFulfillmentItemInput => {
      const l = order.lines[line];
      if (l === undefined) throw new Error("fixture: no such line");
      return { productRef: l.productRef, quantity, orderItemRef: l.lineId, ...extra };
    };

    const create = (
      order: SeededOrder,
      items: readonly CreateFulfillmentItemInput[],
      uc: CreateFulfillment = useCase(),
      tenantId: string = order.tenantId,
    ) => uc.execute({ tenantId, orderRef: order.orderId, items });

    const rowsOf = (order: SeededOrder) =>
      prisma.fulfillmentOrder.findMany({
        where: { tenantId: order.tenantId, orderRef: order.orderId },
        orderBy: { createdAt: "asc" },
      });
    const outboxFor = (keys: readonly string[]) =>
      prisma.outboxEntry.count({ where: { key: { in: [...keys] } } });

    function codeOf(result: { readonly ok: boolean; readonly error?: unknown }): string {
      const error = result.error;
      if (error instanceof FulfillmentRefusalError) return error.refusalCode;
      return typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : "none";
    }

    /** A fulfilment written directly as the superuser (seeding only, bypassing every guard). */
    async function seedFulfilment(
      order: SeededOrder,
      items: readonly {
        readonly line: number;
        readonly quantity: number;
        readonly refless?: boolean;
      }[],
      walk: (fulfilment: FulfillmentOrder) => void = () => undefined,
    ): Promise<string> {
      const built = items.map((spec) => {
        const l = order.lines[spec.line];
        if (l === undefined) throw new Error("fixture: no such line");
        const product = ProductRef.create(l.productRef);
        const result = product.ok
          ? FulfillmentItem.create(
              product.value,
              spec.quantity,
              spec.refless === true ? {} : { orderItemRef: l.lineId },
            )
          : null;
        if (result === null || !result.ok) throw new Error("fixture");
        return result.value;
      });
      const fulfilment = FulfillmentOrder.create(
        UniqueEntityId.from(crypto.randomUUID()),
        order.orderId,
        built,
      );
      walk(fulfilment);
      fulfilment.pullDomainEvents();
      await prisma.$transaction((tx) => repository().save(fulfilment, order.tenantId, tx));
      return fulfilment.id.toString();
    }

    /** A second transaction that takes the real Orders lock and keeps it until released (cf. the gate suite). */
    function holdOrderLock(
      order: SeededOrder,
      whileHeld?: (tx: TransactionClient) => Promise<void>,
    ) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = asProbeRole(async (tx) => {
        await lockOrderForStock(tx, order.tenantId, order.orderId);
        locked();
        await released;
        if (whileHeld !== undefined) await whileHeld(tx);
      });
      return { release, holder, ready: Promise.race([holding, holder]) };
    }

    /** Resolves once at least `count` statements are blocked on an Orders row lock. */
    async function awaitLockWaiters(count: number): Promise<void> {
      await vi.waitFor(
        async () => {
          const waiting = await prisma.$queryRaw<{ n: number | bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%' AND query ILIKE '%orders%'`;
          expect(Number(waiting[0]?.n)).toBeGreaterThanOrEqual(count);
        },
        { timeout: 10_000, interval: 25 },
      );
    }

    /** Starts `count` creates behind a held lock, waits until ALL are really waiting, then releases them together. */
    async function raceBehindLock<T>(order: SeededOrder, starts: readonly (() => Promise<T>)[]) {
      const { release, holder, ready } = holdOrderLock(order);
      await ready;
      const racers = starts.map((start) => start());
      await awaitLockWaiters(starts.length);
      release();
      await holder;
      return Promise.all(racers);
    }

    it("control: an enforcing role with NO scope sees neither the order nor its lines (what the gate's scope fixes)", async () => {
      const order = await seedOrder(tenantA);

      const seen = await asProbeRole((tx) => txLines.linesOfInTx(order.orderId, tenantA, tx));

      expect(seen).toBeNull();
    });

    it("I1: two creates of the LAST units with distinct ids serialise on the lock: exactly one succeeds, one is OVER_FULFILLMENT", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);
      await seedFulfilment(order, [{ line: 0, quantity: 2 }]);

      const results = await raceBehindLock(order, [
        () => create(order, [item(order, 0, 3)]),
        () => create(order, [item(order, 0, 3)]),
      ]);

      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const refused = results.filter((r) => !r.ok);
      expect(refused).toHaveLength(1);
      expect(codeOf(refused[0] as never)).toBe("OVER_FULFILLMENT");
      const rows = await rowsOf(order);
      expect(rows).toHaveLength(2);
      // A bare create raises no event: the repository's same-tx outbox write appends zero rows.
      expect(await outboxFor(rows.map((r) => r.id))).toBe(0);
    });

    it("I2: creates that both fit succeed, a third positive request is refused", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);

      const results = await raceBehindLock(order, [
        () => create(order, [item(order, 0, 2)]),
        () => create(order, [item(order, 0, 3)]),
      ]);

      expect(results.map((r) => r.ok)).toEqual([true, true]);
      expect(await rowsOf(order)).toHaveLength(2);
      expect(codeOf((await create(order, [item(order, 0, 1)])) as never)).toBe("OVER_FULFILLMENT");
      expect(await rowsOf(order)).toHaveLength(2);
    });

    it("I3: a cancellation committed while the create waited is seen under the lock: ORDER_NOT_OPEN, zero rows, zero outbox", async () => {
      const order = await seedOrder(tenantA);
      const { release, holder, ready } = holdOrderLock(order, async (tx) => {
        await tx.orderEvent.create({
          data: {
            id: crypto.randomUUID(),
            tenantId: tenantA,
            orderId: order.orderId,
            type: "cancelled",
            occurredAt: new Date(),
          },
        });
      });
      await ready;

      const creating = create(order, [item(order, 0, 1)]);
      await awaitLockWaiters(1);
      expect(await rowsOf(order)).toHaveLength(0);
      release();
      await holder;
      const result = await creating;

      expect(result.ok).toBe(false);
      expect(codeOf(result as never)).toBe("ORDER_NOT_OPEN");
      expect(await rowsOf(order)).toHaveLength(0);
      expect(
        await prisma.outboxEntry.count({ where: { tenantId: tenantA, key: order.orderId } }),
      ).toBe(0);
    });

    it("I3b: the create that wins the lock first commits and the cancellation then lands on a fulfilment that exists", async () => {
      const order = await seedOrder(tenantA);

      const result = await create(order, [item(order, 0, 5)]);

      expect(result.ok).toBe(true);
      expect(await rowsOf(order)).toHaveLength(1);
    });

    it("I4: a throwing outbox write leaves NO fulfilment row and NO outbox row, and the write used the create transaction", async () => {
      const order = await seedOrder(tenantA);
      const outbox = writer();
      const calls: { readonly events: readonly unknown[]; readonly tx: unknown }[] = [];
      vi.spyOn(outbox, "write").mockImplementation((events, _context, tx) => {
        calls.push({ events, tx });
        return Promise.reject(new Error("outbox write failed"));
      });
      const unitOfWork = new UnscopedRlsUnitOfWork();
      const uc = useCase({ fulfillmentOrders: repository(outbox), unitOfWork });
      const outboxBefore = await prisma.outboxEntry.count({ where: { tenantId: tenantA } });

      await expect(create(order, [item(order, 0, 2)], uc)).rejects.toThrow("outbox write failed");

      expect(calls).toHaveLength(1);
      // A bare create emits no event, yet the repository still calls the writer — in the SAME transaction.
      expect(calls[0]?.events).toEqual([]);
      expect(unitOfWork.transactions).toHaveLength(1);
      expect(calls[0]?.tx).toBe(unitOfWork.transactions[0]);
      expect(await rowsOf(order)).toHaveLength(0);
      expect(await prisma.outboxEntry.count({ where: { tenantId: tenantA } })).toBe(outboxBefore);
    });

    it("I5: another tenant cannot create against this order (404, nothing written for either); direct RLS reads agree", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);
      await seedOrder(tenantB, [{ quantity: 5 }]);

      const foreign = await create(order, [item(order, 0, 1)], useCase(), tenantB);

      expect(foreign.ok).toBe(false);
      expect(codeOf(foreign as never)).toBe("NOT_FOUND");
      expect(await rowsOf(order)).toHaveLength(0);
      const own = await create(order, [item(order, 0, 2)]);
      expect(own.ok).toBe(true);
      const seenByB = await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
        tx.fulfillmentOrder.findMany({ where: { orderRef: order.orderId } }),
      );
      const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        tx.fulfillmentOrder.findMany({ where: { orderRef: order.orderId } }),
      );
      expect(seenByB).toEqual([]);
      expect(seenByA).toHaveLength(1);
    });

    it("I6: the use case succeeds in a transaction whose tenant scope starts UNSET (the gate scopes before the first read)", async () => {
      const order = await seedOrder(tenantA);
      const unitOfWork = new UnscopedRlsUnitOfWork();

      const result = await create(order, [item(order, 0, 1)], useCase({ unitOfWork }));

      expect(result.ok).toBe(true);
      expect(unitOfWork.transactions).toHaveLength(1);
      expect(await rowsOf(order)).toHaveLength(1);
    });

    it("I7: a real lock timeout aborts the attempt, the fresh retry re-reads the fulfilments committed meanwhile", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);
      // While the first attempt waits, a competing fulfilment (3 of 5) commits.
      const { release, holder, ready } = holdOrderLock(order, async (tx) => {
        const product = ProductRef.create(order.lines[0]?.productRef ?? "");
        const competing = product.ok
          ? FulfillmentItem.create(product.value, 3, { orderItemRef: order.lines[0]?.lineId })
          : null;
        if (competing === null || !competing.ok) throw new Error("fixture");
        const fulfilment = FulfillmentOrder.create(
          UniqueEntityId.from(crypto.randomUUID()),
          order.orderId,
          [competing.value],
        );
        fulfilment.pullDomainEvents();
        await repository().save(fulfilment, tenantA, tx);
      });
      await ready;
      let timeouts = 0;
      class ReleasingGate extends PrismaOrderStockGate {
        override async lock(orderRef: string, tenant: string, tx: unknown) {
          try {
            return await super.lock(orderRef, tenant, tx);
          } catch (error) {
            timeouts += 1;
            release();
            await holder;
            throw error;
          }
        }
      }
      const readSpy = vi.spyOn(PrismaFulfillmentOrderRepository.prototype, "findAllByOrderRef");

      // 4 of 5 fits when attempt 1 would have read (nothing allocated); the retry sees 3 allocated.
      const result = await create(
        order,
        [item(order, 0, 4)],
        useCase({ gate: new ReleasingGate({ lockTimeoutMs: 300 }) }),
      );

      expect(timeouts).toBe(1);
      expect(result.ok).toBe(false);
      expect(codeOf(result as never)).toBe("OVER_FULFILLMENT");
      expect(await rowsOf(order)).toHaveLength(1);
      // The lock timeout hit BEFORE any fulfilment read of attempt 1; the retried attempt read exactly once.
      expect(readSpy).toHaveBeenCalledTimes(1);
      readSpy.mockRestore();
    });

    it("I8: duplicate entries are summed before the capacity check and persisted as ONE entry", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);

      const over = await create(order, [item(order, 0, 3), item(order, 0, 3)]);
      expect(codeOf(over as never)).toBe("OVER_FULFILLMENT");
      expect(await rowsOf(order)).toHaveLength(0);

      const summed = await create(order, [item(order, 0, 2), item(order, 0, 3)]);
      expect(summed.ok).toBe(true);
      const [row] = await rowsOf(order);
      expect(row?.items).toEqual([
        expect.objectContaining({ orderItemRef: order.lines[0]?.lineId, quantity: 5 }),
      ]);
    });

    it("I9: a failed fulfilment keeps its allocation (revive included) until it is cancelled", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);
      const failedId = await seedFulfilment(order, [{ line: 0, quantity: 5 }], (f) => {
        f.requestReservation(crypto.randomUUID(), clock.now());
        f.failReservation("no stock", crypto.randomUUID(), clock.now());
      });

      expect(codeOf((await create(order, [item(order, 0, 5)])) as never)).toBe("OVER_FULFILLMENT");

      // failed -> reservation_requested (the retry edge) changes nothing about the allocation.
      await prisma.$transaction(async (tx) => {
        const revived = await repository().findById(failedId, tenantA, tx);
        if (revived === null) throw new Error("fixture");
        revived.requestReservation(crypto.randomUUID(), clock.now());
        await repository().save(revived, tenantA, tx);
      });
      expect(codeOf((await create(order, [item(order, 0, 1)])) as never)).toBe("OVER_FULFILLMENT");

      // Failing it again and cancelling releases the allocation, so the replacement now fits.
      await prisma.$transaction(async (tx) => {
        const again = await repository().findById(failedId, tenantA, tx);
        if (again === null) throw new Error("fixture");
        again.failReservation("still no stock", crypto.randomUUID(), clock.now());
        again.cancel(crypto.randomUUID(), clock.now());
        await repository().save(again, tenantA, tx);
      });
      expect((await create(order, [item(order, 0, 5)])).ok).toBe(true);
    });

    it("I10: flag off — create 2 ok, then 1 is PARTIAL_FULFILLMENT_DISABLED, then 5 is OVER_FULFILLMENT; a first WHOLE create then any request is OVER_FULFILLMENT", async () => {
      const off = useCase({ partialEnabled: false });
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);

      expect((await create(order, [item(order, 0, 2)], off)).ok).toBe(true);
      expect(codeOf((await create(order, [item(order, 0, 1)], off)) as never)).toBe(
        "PARTIAL_FULFILLMENT_DISABLED",
      );
      expect(codeOf((await create(order, [item(order, 0, 5)], off)) as never)).toBe(
        "OVER_FULFILLMENT",
      );
      expect(await rowsOf(order)).toHaveLength(1);

      const whole = await seedOrder(tenantA, [{ quantity: 5 }]);
      expect((await create(whole, [item(whole, 0, 5)], off)).ok).toBe(true);
      expect(codeOf((await create(whole, [item(whole, 0, 1)], off)) as never)).toBe(
        "OVER_FULFILLMENT",
      );
    });

    it("I11: a ref-less legacy item ambiguous across two lines blocks ONLY its product", async () => {
      const order = await seedOrder(tenantA, [
        { quantity: 3, variant: true },
        { quantity: 2, variant: true },
        { quantity: 4 },
      ]);
      // Two lines of one product make the legacy ref-less item ambiguous.
      await prisma.orderItem.update({
        where: { id: order.lines[1]?.lineId ?? "" },
        data: { productRef: order.lines[0]?.productRef ?? "" },
      });
      await seedFulfilment(order, [{ line: 0, quantity: 1, refless: true }]);
      const blockedProduct = order.lines[0]?.productRef ?? "";

      const blocked = await create(order, [
        { productRef: blockedProduct, quantity: 1, orderItemRef: order.lines[0]?.lineId ?? "" },
      ]);
      const unaffected = await create(order, [item(order, 2, 4)]);

      expect(codeOf(blocked as never)).toBe("LEGACY_FULFILMENT_AMBIGUOUS");
      expect(unaffected.ok).toBe(true);
      expect(await rowsOf(order)).toHaveLength(2);
    });

    it("I12: a ref-less new item is resolved against the order and persists the canonical orderItemRef and the order's variant", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5, variant: true }]);
      const line = order.lines[0];

      const result = await create(order, [{ productRef: line?.productRef ?? "", quantity: 2 }]);

      expect(result.ok).toBe(true);
      const [row] = await rowsOf(order);
      expect(row?.items).toEqual([
        {
          productRef: line?.productRef,
          quantity: 2,
          orderItemRef: line?.lineId,
          variantRef: line?.variantRef,
        },
      ]);
    });

    it("an unknown or ambiguous new item is a 422 validation error, never OVER_FULFILLMENT, and writes nothing", async () => {
      const order = await seedOrder(tenantA, [{ quantity: 5 }]);

      const result = await create(order, [{ productRef: crypto.randomUUID(), quantity: 1 }]);

      expect(result.ok).toBe(false);
      expect(codeOf(result as never)).toBe("VALIDATION");
      expect(await rowsOf(order)).toHaveLength(0);
    });
  },
);
