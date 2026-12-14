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
import { CreateFulfillment } from "../application/create-fulfillment.use-case";
import { EnsureCarrierTarget } from "../application/ensure-carrier-target.use-case";
import type { OrderLineFact, OrderLinesPort } from "../application/ports";
import { FulfillmentEventTranslator } from "./fulfillment-event-translator";
import { PrismaFulfillmentOrderRepository } from "./prisma-fulfillment-order-repository";
import { PrismaOrderStockGate } from "./prisma-order-stock-gate";

/**
 * Wave 3b-1b-2 / T2-B — `EnsureCarrierTarget` (the Bosta whole-order target) under the Orders row lock on REAL
 * PostgreSQL (CI only: `DATABASE_URL_TEST`; a skipped file proves nothing). Same harness as
 * `prisma-create-fulfillment.integration.test.ts`: every call runs as the throwaway NOBYPASSRLS probe role in a
 * transaction whose `app.tenant_id` starts UNSET, each racer is its own pooled connection, and two tenants are used.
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
  "EnsureCarrierTarget under the Orders lock (integration)",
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
      tenantA = `tenant-itest-carrier-a-${crypto.randomUUID()}`;
      tenantB = `tenant-itest-carrier-b-${crypto.randomUUID()}`;
    });

    const asProbeRole = <T>(work: (tx: TransactionClient) => Promise<T>): Promise<T> =>
      prisma.$transaction(
        async (tx) => {
          await setRlsProbeRole(tx);
          return work(tx);
        },
        { timeout: LONG.timeoutMs, maxWait: LONG.maxWaitMs },
      );

    class UnscopedRlsUnitOfWork implements TransactionalUnitOfWork<TransactionClient> {
      readonly transactions: TransactionClient[] = [];
      run<T>(work: (context: TransactionClient) => Promise<T>): Promise<T> {
        return asProbeRole((tx) => {
          this.transactions.push(tx);
          return work(tx);
        });
      }
    }

    function repository() {
      return new PrismaFulfillmentOrderRepository({
        prisma,
        outbox: new OutboxWriter<TransactionClient>({
          store: new PrismaOutboxStore(prisma),
          translator: new FulfillmentEventTranslator(),
          serializer: new InMemoryEventSerializer(),
          clock,
          producer: "fulfillment",
        }),
        context: rootEventContext(ids),
      });
    }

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

    function shared(unitOfWork: UnscopedRlsUnitOfWork = new UnscopedRlsUnitOfWork()) {
      return {
        fulfillmentOrders: repository(),
        unitOfWork,
        idGenerator: ids,
        clock,
        orderLines: txLines,
        orderStockGate: new PrismaOrderStockGate(),
      };
    }
    const ensureUseCase = (unitOfWork?: UnscopedRlsUnitOfWork) =>
      new EnsureCarrierTarget(shared(unitOfWork));
    const manualUseCase = () =>
      new CreateFulfillment({ ...shared(), partialFulfillmentEnabled: true });

    async function seedOrder(
      tenantId: string,
      specs: readonly { readonly quantity: number; readonly variant?: boolean }[] = [
        { quantity: 5 },
        { quantity: 3, variant: true },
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

    const rowsOf = (order: SeededOrder) =>
      prisma.fulfillmentOrder.findMany({
        where: { tenantId: order.tenantId, orderRef: order.orderId },
        orderBy: { createdAt: "asc" },
      });

    function codeOf(result: { readonly ok: boolean; readonly error?: unknown }): string {
      const error = result.error;
      if (error instanceof FulfillmentRefusalError) return error.refusalCode;
      return typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : "none";
    }

    const ensure = (
      order: SeededOrder,
      uc: EnsureCarrierTarget = ensureUseCase(),
      tenantId = order.tenantId,
    ) => uc.execute({ tenantId, orderRef: order.orderId });
    const manual = (order: SeededOrder, line: number, quantity: number) => {
      const l = order.lines[line];
      if (l === undefined) throw new Error("fixture: no such line");
      return manualUseCase().execute({
        tenantId: order.tenantId,
        orderRef: order.orderId,
        items: [{ productRef: l.productRef, quantity, orderItemRef: l.lineId }],
      });
    };

    /** `quantities[i]` of line `i` (0 skips the line). Written as the superuser, bypassing every guard. */
    async function seedFulfilment(
      order: SeededOrder,
      quantities: readonly number[],
      walk: (fulfilment: FulfillmentOrder) => void = () => undefined,
    ): Promise<string> {
      const built: FulfillmentItem[] = [];
      quantities.forEach((quantity, index) => {
        const l = order.lines[index];
        if (l === undefined) throw new Error("fixture: no such line");
        if (quantity === 0) return;
        const product = ProductRef.create(l.productRef);
        const result = product.ok
          ? FulfillmentItem.create(product.value, quantity, {
              orderItemRef: l.lineId,
              ...(l.variantRef === null ? {} : { variantRef: l.variantRef }),
            })
          : null;
        if (result === null || !result.ok) throw new Error("fixture");
        built.push(result.value);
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
    const dispatched = (f: FulfillmentOrder) =>
      f.dispatchManually({}, () => crypto.randomUUID(), clock.now());
    const cancelled = (f: FulfillmentOrder) => {
      f.requestReservation(crypto.randomUUID(), clock.now());
      f.failReservation("no stock", crypto.randomUUID(), clock.now());
      f.cancel(crypto.randomUUID(), clock.now());
    };
    const failed = (f: FulfillmentOrder) => {
      f.requestReservation(crypto.randomUUID(), clock.now());
      f.failReservation("no stock", crypto.randomUUID(), clock.now());
    };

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

    /**
     * Starts the racers IN ORDER behind a held lock (each is confirmed to be waiting before the next starts, so the
     * lock queue order is the array order), then releases them.
     */
    async function raceInOrder<const Starts extends readonly (() => Promise<unknown>)[]>(
      order: SeededOrder,
      starts: Starts,
    ): Promise<{ -readonly [K in keyof Starts]: Awaited<ReturnType<Starts[K]>> }> {
      const { release, holder, ready } = holdOrderLock(order);
      await ready;
      const racers: Promise<unknown>[] = [];
      for (const [index, start] of starts.entries()) {
        racers.push(start());
        await awaitLockWaiters(index + 1);
      }
      release();
      await holder;
      return (await Promise.all(racers)) as {
        -readonly [K in keyof Starts]: Awaited<ReturnType<Starts[K]>>;
      };
    }

    it("E1: no fulfilment → the full target is created as the canonical order lines, in ONE transaction, with no provider-side effect", async () => {
      const order = await seedOrder(tenantA);
      const unitOfWork = new UnscopedRlsUnitOfWork();
      const readSpy = vi.spyOn(PrismaFulfillmentOrderRepository.prototype, "findAllByOrderRef");
      const saveSpy = vi.spyOn(PrismaFulfillmentOrderRepository.prototype, "save");

      const result = await ensure(order, ensureUseCase(unitOfWork));

      expect(result.ok).toBe(true);
      expect(unitOfWork.transactions).toHaveLength(1);
      // The fulfilments are read and the target saved INSIDE the one locked transaction.
      expect(readSpy.mock.calls[0]?.[2]).toBe(unitOfWork.transactions[0]);
      expect(saveSpy.mock.calls[0]?.[2]).toBe(unitOfWork.transactions[0]);
      readSpy.mockRestore();
      saveSpy.mockRestore();
      const rows = await rowsOf(order);
      expect(rows).toHaveLength(1);
      const byLine = <T extends { readonly orderItemRef?: string }>(items: readonly T[]) =>
        [...items].sort((x, y) => (x.orderItemRef ?? "").localeCompare(y.orderItemRef ?? ""));
      expect(byLine((rows[0]?.items ?? []) as { orderItemRef?: string }[])).toEqual(
        byLine(
          order.lines.map((line) => ({
            productRef: line.productRef,
            quantity: line.quantity,
            orderItemRef: line.lineId,
            ...(line.variantRef === null ? {} : { variantRef: line.variantRef }),
          })),
        ),
      );
      if (result.ok) {
        expect(result.value).toMatchObject({ fulfillmentOrderId: rows[0]?.id, created: true });
      }
    });

    it("E2: manual partial create vs the Bosta call, MANUAL first in the lock queue: the manual wins, Bosta is CARRIER_PARTIAL_UNSUPPORTED", async () => {
      const order = await seedOrder(tenantA);

      const [manualResult, carrier] = await raceInOrder(order, [
        () => manual(order, 0, 2),
        () => ensure(order),
      ]);

      expect(manualResult.ok).toBe(true);
      expect(carrier.ok).toBe(false);
      expect(codeOf(carrier as never)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
      const rows = await rowsOf(order);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.items).toHaveLength(1);
    });

    it("E3: manual partial create vs the Bosta call, BOSTA first in the lock queue: the full target wins, the manual partial is OVER_FULFILLMENT", async () => {
      const order = await seedOrder(tenantA);

      const [carrier, manualResult] = await raceInOrder(order, [
        () => ensure(order),
        () => manual(order, 0, 2),
      ]);

      expect(carrier.ok).toBe(true);
      expect(manualResult.ok).toBe(false);
      expect(codeOf(manualResult as never)).toBe("OVER_FULFILLMENT");
      const rows = await rowsOf(order);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.items).toHaveLength(order.lines.length);
    });

    it("E4: two concurrent Bosta calls create exactly ONE full target and both hand on the SAME id", async () => {
      const order = await seedOrder(tenantA);

      const [first, second] = await raceInOrder(order, [() => ensure(order), () => ensure(order)]);

      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(first.value.fulfillmentOrderId).toBe(second.value.fulfillmentOrderId);
      expect([first.value.created, second.value.created].sort()).toEqual([false, true]);
      expect(await rowsOf(order)).toHaveLength(1);
    });

    it("E5: a cancellation committed while the Bosta call waited is seen under the lock: ORDER_NOT_OPEN, zero rows", async () => {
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

      const racing = ensure(order);
      await awaitLockWaiters(1);
      release();
      await holder;
      const result = await racing;

      expect(result.ok).toBe(false);
      expect(codeOf(result as never)).toBe("ORDER_NOT_OPEN");
      expect(await rowsOf(order)).toHaveLength(0);
    });

    it("E6: a dispatched 2-of-5 partial + the remainder target: refused CARRIER_PARTIAL_UNSUPPORTED, nothing converted or written", async () => {
      const order = await seedOrder(tenantA);
      await seedFulfilment(order, [2, 0], dispatched);
      const remainder = await seedFulfilment(order, [3, 3]);
      const before = await rowsOf(order);

      const result = await ensure(order);

      expect(result.ok).toBe(false);
      expect(codeOf(result as never)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
      const after = await rowsOf(order);
      expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id));
      expect(after.find((row) => row.id === remainder)?.items).toHaveLength(2);
      expect(JSON.stringify(after.map((row) => row.items))).toBe(
        JSON.stringify(before.map((row) => row.items)),
      );
    });

    it("E7: two pre-dispatch partials, and a single partial target, are refused", async () => {
      const two = await seedOrder(tenantA);
      await seedFulfilment(two, [2, 0]);
      await seedFulfilment(two, [3, 3]);
      const one = await seedOrder(tenantA);
      await seedFulfilment(one, [2, 3]);

      expect(codeOf((await ensure(two)) as never)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
      expect(codeOf((await ensure(one)) as never)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
      expect(await rowsOf(two)).toHaveLength(2);
      expect(await rowsOf(one)).toHaveLength(1);
    });

    it("E8: cancelled history + ONE full target is allowed (the target is returned); a FAILED full target is allowed (O-1)", async () => {
      const withHistory = await seedOrder(tenantA);
      await seedFulfilment(withHistory, [2, 0], cancelled);
      const target = await seedFulfilment(withHistory, [5, 3]);
      const withFailed = await seedOrder(tenantA);
      const failedTarget = await seedFulfilment(withFailed, [5, 3], failed);

      const a = await ensure(withHistory);
      const b = await ensure(withFailed);

      expect(a.ok && b.ok).toBe(true);
      if (!a.ok || !b.ok) return;
      expect(a.value).toMatchObject({ fulfillmentOrderId: target, created: false });
      expect(b.value).toMatchObject({
        fulfillmentOrderId: failedTarget,
        status: "failed",
        created: false,
      });
      expect(await rowsOf(withHistory)).toHaveLength(2);
      expect(await rowsOf(withFailed)).toHaveLength(1);
    });

    it("E9: void / relabel retries reuse the same target (no second fulfilment)", async () => {
      const order = await seedOrder(tenantA);

      const first = await ensure(order);
      const retry = await ensure(order);
      const again = await ensure(order);

      expect(first.ok && retry.ok && again.ok).toBe(true);
      if (!first.ok || !retry.ok || !again.ok) return;
      expect(retry.value).toMatchObject({
        fulfillmentOrderId: first.value.fulfillmentOrderId,
        created: false,
      });
      expect(again.value.fulfillmentOrderId).toBe(first.value.fulfillmentOrderId);
      expect(await rowsOf(order)).toHaveLength(1);
    });

    it("E10: another tenant cannot take or create a target for this order (404, nothing written); direct RLS reads agree", async () => {
      const order = await seedOrder(tenantA);
      await seedOrder(tenantB);

      const foreign = await ensure(order, ensureUseCase(), tenantB);

      expect(foreign.ok).toBe(false);
      expect(codeOf(foreign as never)).toBe("NOT_FOUND");
      expect(await rowsOf(order)).toHaveLength(0);
      const own = await ensure(order);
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

    it("E11: ref-ambiguous legacy data refuses LEGACY_FULFILMENT_AMBIGUOUS and writes nothing", async () => {
      const order = await seedOrder(tenantA, [
        { quantity: 3, variant: true },
        { quantity: 2, variant: true },
      ]);
      await prisma.orderItem.update({
        where: { id: order.lines[1]?.lineId ?? "" },
        data: { productRef: order.lines[0]?.productRef ?? "" },
      });
      const product = ProductRef.create(order.lines[0]?.productRef ?? "");
      const legacy = product.ok ? FulfillmentItem.create(product.value, 1) : null;
      if (legacy === null || !legacy.ok) throw new Error("fixture");
      const fulfilment = FulfillmentOrder.create(
        UniqueEntityId.from(crypto.randomUUID()),
        order.orderId,
        [legacy.value],
      );
      fulfilment.pullDomainEvents();
      await prisma.$transaction((tx) => repository().save(fulfilment, tenantA, tx));

      const result = await ensure(order);

      expect(codeOf(result as never)).toBe("LEGACY_FULFILMENT_AMBIGUOUS");
      expect(await rowsOf(order)).toHaveLength(1);
    });
  },
);
