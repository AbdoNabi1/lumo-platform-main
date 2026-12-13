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
  runWithRlsRoleUnscoped,
} from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { AdvanceFulfillment } from "../application/fulfillment-lifecycle.use-cases";
import { lockedFindById } from "../application/order-stock-lock";
import { MirrorShipmentStatus } from "../application/carrier-fulfillment.use-cases";
import { RecordCarrierWebhook } from "../application/record-carrier-webhook.use-case";
import { MarkFulfillmentShipped } from "../application/mark-fulfillment-shipped.use-case";
import type { NotificationPort } from "../application/ports";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { CarrierReference, TrackingNumber } from "../domain/value-objects/fulfillment-refs";
import { FulfillmentEventTranslator } from "./fulfillment-event-translator";
import { InMemoryProcessedCarrierWebhookStore } from "./in-memory-port-adapters";
import { PrismaFulfillmentOrderRepository } from "./prisma-fulfillment-order-repository";
import { PrismaOrderStockGate } from "./prisma-order-stock-gate";

/**
 * Wave 3b-1b / T2-B2 — the dispatch-persistence lock seam on REAL PostgreSQL (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; a skipped file proves nothing).
 *
 * Every producer runs as the throwaway NOBYPASSRLS probe role in a transaction whose `app.tenant_id` is
 * initially UNSET (`runWithRlsRoleUnscoped`), exactly like a `PrismaUnitOfWork` transaction: the gate must scope
 * the transaction BEFORE the peek, otherwise an enforcing role sees no fulfilment and never reaches the lock.
 * A test that pre-sets the tenant before entering the use case would conceal that bug.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
  { schema: "platform", table: "outbox" },
] as const;
const LONG = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

describe.runIf(Boolean(databaseUrl))(
  "dispatch persistence under the Orders lock (integration)",
  () => {
    let prisma: Database;
    const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };
    const ids: IdGenerator = { generate: () => crypto.randomUUID() };
    let tenantId = "";

    beforeAll(async () => {
      prisma = createTestPrismaClient(databaseUrl);
      await ensureRlsProbeRole(prisma, TABLES);
    });

    afterAll(async () => {
      await prisma.$disconnect();
    });

    beforeEach(() => {
      expect.hasAssertions();
      tenantId = `tenant-itest-gate-${crypto.randomUUID()}`;
    });

    /** A unit of work whose transactions run as the enforcing role with NO tenant scope set. */
    class UnscopedRlsUnitOfWork implements TransactionalUnitOfWork<TransactionClient> {
      run<T>(work: (context: TransactionClient) => Promise<T>): Promise<T> {
        return runWithRlsRoleUnscoped(prisma, TABLES, work, LONG);
      }
    }

    function repository() {
      const outbox = new OutboxWriter<TransactionClient>({
        store: new PrismaOutboxStore(prisma),
        translator: new FulfillmentEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock,
        producer: "fulfillment",
      });
      return new PrismaFulfillmentOrderRepository({
        prisma,
        outbox,
        context: rootEventContext(ids),
      });
    }

    async function seedOrder(): Promise<string> {
      const id = crypto.randomUUID();
      await prisma.order.create({
        data: {
          id,
          tenantId,
          orderNumber: `ITEST-${id.slice(0, 8)}`,
          customerRef: "customer-itest",
          currency: "EGP",
        },
      });
      return id;
    }

    /** A fulfilment walked to `packing_completed` for `orderRef` (not yet persisted). */
    function packingCompleted(orderRef: string): FulfillmentOrder {
      const product = ProductRef.create(crypto.randomUUID());
      const item = product.ok ? FulfillmentItem.create(product.value, 1) : null;
      if (item === null || !item.ok) throw new Error("fixture");
      const order = FulfillmentOrder.create(UniqueEntityId.from(ids.generate()), orderRef, [
        item.value,
      ]);
      for (const step of [
        "reservation_requested",
        "confirmed",
        "picking_started",
        "picking_completed",
        "packing_started",
        "packing_completed",
      ] as const) {
        order.transition(step, ids.generate(), clock.now());
      }
      return order;
    }

    /** A fulfilment at `packing_completed` — a legal start of the manual hand-off — written as the superuser. */
    async function seedPackingCompleted(orderRef: string): Promise<string> {
      const order = packingCompleted(orderRef);
      order.pullDomainEvents();
      await prisma.$transaction((tx) => repository().save(order, tenantId, tx));
      return order.id.toString();
    }

    /** A fulfilment at `tracking_assigned` for `orderRef`, written as the superuser (seeding only). */
    async function seedTrackingAssigned(orderRef: string): Promise<string> {
      const carrier = CarrierReference.create("bosta", "del-1");
      const tracking = TrackingNumber.create("T-1");
      if (!carrier.ok || !tracking.ok) throw new Error("fixture");
      const order = packingCompleted(orderRef);
      order.createShipment(carrier.value, ids.generate(), clock.now());
      order.assignTracking(tracking.value, ids.generate(), clock.now());
      order.pullDomainEvents();
      await prisma.$transaction((tx) => repository().save(order, tenantId, tx));
      return order.id.toString();
    }

    async function row(fulfillmentOrderId: string) {
      return prisma.fulfillmentOrder.findUnique({ where: { id: fulfillmentOrderId } });
    }

    function deps(gate = new PrismaOrderStockGate(), notifications?: NotificationPort) {
      return {
        fulfillmentOrders: repository(),
        unitOfWork: new UnscopedRlsUnitOfWork(),
        idGenerator: ids,
        clock,
        orderStockGate: gate,
        ...(notifications === undefined ? {} : { notifications }),
      };
    }

    function recordingNotifications() {
      const calls: unknown[][] = [];
      const port: NotificationPort = {
        notify: (...args) => {
          calls.push(args);
          return Promise.resolve();
        },
      };
      return { calls, port };
    }

    /** A second transaction that takes the real Orders lock, signals it holds it, and keeps it until released. */
    function holdOrderLock(orderId: string, whileHeld?: (tx: TransactionClient) => Promise<void>) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = runWithRlsRoleUnscoped(
        prisma,
        TABLES,
        async (tx) => {
          await lockOrderForStock(tx, tenantId, orderId);
          locked();
          await released;
          if (whileHeld !== undefined) await whileHeld(tx);
        },
        LONG,
      );
      return { release, holder, ready: Promise.race([holding, holder]) };
    }

    /** Resolves once a statement is blocked on an Orders row lock (the dispatch is really waiting). */
    async function awaitLockWaiter(): Promise<void> {
      await vi.waitFor(
        async () => {
          const waiting = await prisma.$queryRaw<{ n: number | bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE%' AND query ILIKE '%orders%'`;
          expect(Number(waiting[0]?.n)).toBeGreaterThanOrEqual(1);
        },
        { timeout: 10_000, interval: 25 },
      );
    }

    const PRODUCERS: readonly {
      readonly name: string;
      /** Seeds the producer's starting fulfilment (as the superuser) and returns its id. */
      readonly seed: (orderRef: string) => Promise<string>;
      readonly start: string;
      readonly run: (
        d: ReturnType<typeof deps>,
        fulfillmentOrderId: string,
      ) => Promise<{ readonly ok: boolean }>;
    }[] = [
      {
        name: "generic advance",
        seed: seedTrackingAssigned,
        start: "tracking_assigned",
        run: (d, id) =>
          new AdvanceFulfillment(d).execute({
            tenantId,
            fulfillmentOrderId: id,
            toStatus: "shipment_dispatched",
          }),
      },
      {
        name: "generic webhook",
        seed: seedTrackingAssigned,
        start: "tracking_assigned",
        run: (d, id) =>
          new RecordCarrierWebhook({
            ...d,
            processedCarrierWebhooks: new InMemoryProcessedCarrierWebhookStore(),
          }).execute({
            tenantId,
            fulfillmentOrderId: id,
            carrier: "bosta",
            eventId: "e-1",
            kind: "dispatched",
          }),
      },
      {
        name: "carrier mirror",
        seed: seedTrackingAssigned,
        start: "tracking_assigned",
        run: (d, id) =>
          new MirrorShipmentStatus(d).execute({
            tenantId,
            fulfillmentOrderId: id,
            shipmentStatus: "carrier_accepted",
            trackingNumber: "T-1",
          }),
      },
      {
        name: "manual mark-as-shipped",
        seed: seedPackingCompleted,
        start: "packing_completed",
        run: (d, id) => new MarkFulfillmentShipped(d).execute({ tenantId, fulfillmentOrderId: id }),
      },
    ];

    it("control: an enforcing role with NO scope sees no fulfilment at all (what the gate's scope fixes)", async () => {
      const orderId = await seedOrder();
      const id = await seedTrackingAssigned(orderId);

      const seen = await runWithRlsRoleUnscoped(
        prisma,
        TABLES,
        (tx) => repository().findById(id, tenantId, tx),
        LONG,
      );

      expect(seen).toBeNull();
    });

    it.each(PRODUCERS.map((producer) => [producer.name, producer] as const))(
      "%s: with the tenant scope initially UNSET, the gate scopes first, locks and persists the dispatch",
      async (_name, producer) => {
        const orderId = await seedOrder();
        const id = await producer.seed(orderId);

        const result = await producer.run(deps(), id);

        expect(result.ok).toBe(true);
        const stored = await row(id);
        expect(stored?.status).toBe("shipment_dispatched");
        expect(stored?.dispatchedAt).toEqual(clock.now());
      },
    );

    it.each(PRODUCERS.map((producer) => [producer.name, producer] as const))(
      "%s: waits for a transaction holding the order lock, then proceeds after it commits",
      async (_name, producer) => {
        const orderId = await seedOrder();
        const id = await producer.seed(orderId);
        const { release, holder, ready } = holdOrderLock(orderId);
        await ready;
        let settled = false;

        const dispatch = producer.run(deps(), id).then((result) => {
          settled = true;
          return result;
        });
        await awaitLockWaiter();
        expect(settled).toBe(false);
        expect((await row(id))?.status).toBe(producer.start);

        release();
        await holder;
        const result = await dispatch;

        expect(result.ok).toBe(true);
        expect((await row(id))?.status).toBe("shipment_dispatched");
      },
    );

    it("a cancellation committed while the dispatch waited is seen under the lock (open:false), and a carrier observation still dispatches", async () => {
      const orderId = await seedOrder();
      const id = await seedTrackingAssigned(orderId);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const canceller = runWithRlsRoleUnscoped(
        prisma,
        TABLES,
        async (tx) => {
          await lockOrderForStock(tx, tenantId, orderId);
          locked();
          await released;
          await tx.orderEvent.create({
            data: {
              id: crypto.randomUUID(),
              tenantId,
              orderId,
              type: "cancelled",
              occurredAt: new Date(),
            },
          });
        },
        LONG,
      );
      await Promise.race([holding, canceller]);

      const locking = runWithRlsRoleUnscoped(
        prisma,
        TABLES,
        (tx) => lockedFindById({ ...deps(), fulfillmentOrders: repository() }, tx, id, tenantId),
        LONG,
      );
      release();
      await canceller;
      const found = await locking;
      const webhook = await PRODUCERS[1]?.run(deps(), id);

      expect(found.lock).toEqual({ exists: true, open: false });
      expect(webhook?.ok).toBe(true);
      expect((await row(id))?.status).toBe("shipment_dispatched");
    });

    it("manual mark-as-shipped with the scope initially UNSET persists the hand-off facts, the marker and the outbox, and mails once after commit", async () => {
      const orderId = await seedOrder();
      const id = await seedPackingCompleted(orderId);
      const outboxBefore = await prisma.outboxEntry.count({ where: { key: id } });
      const mails = recordingNotifications();

      const result = await new MarkFulfillmentShipped(
        deps(new PrismaOrderStockGate(), mails.port),
      ).execute({
        tenantId,
        fulfillmentOrderId: id,
        carrierName: "Local Courier",
        trackingNumber: "T-77",
        trackingUrl: "https://track.example/77",
      });

      expect(result).toEqual({
        ok: true,
        value: { fulfillmentOrderId: id, status: "shipment_dispatched" },
      });
      const stored = await row(id);
      expect(stored?.status).toBe("shipment_dispatched");
      expect(stored?.dispatchedAt).toEqual(clock.now());
      expect(stored?.manualCarrierName).toBe("Local Courier");
      expect(stored?.trackingNumber).toBe("T-77");
      expect(stored?.trackingUrl).toBe("https://track.example/77");
      // No carrier is invented: the established persistence encodes an absent carrier reference as the JSON
      // object `{}` (fulfillment-order.mapper.ts), never SQL/JSON null — and it maps back to "absent".
      expect(stored?.carrierReference).toEqual({});
      const reread = await prisma.$transaction((tx) => repository().findById(id, tenantId, tx));
      expect(reread?.carrierReference).toBeUndefined();
      expect(reread?.manualCarrierName).toBe("Local Courier");
      expect(await prisma.outboxEntry.count({ where: { key: id } })).toBeGreaterThan(outboxBefore);
      expect(mails.calls).toHaveLength(1);
      expect(mails.calls[0]?.[1]).toBe("shipment_dispatched");
    });

    it("manual mark-as-shipped refuses ORDER_NOT_OPEN when a cancellation committed before it got the lock: unchanged, no outbox, no mail", async () => {
      const orderId = await seedOrder();
      const id = await seedPackingCompleted(orderId);
      const outboxBefore = await prisma.outboxEntry.count({ where: { key: id } });
      const mails = recordingNotifications();
      const { release, holder, ready } = holdOrderLock(orderId, async (tx) => {
        await tx.orderEvent.create({
          data: {
            id: crypto.randomUUID(),
            tenantId,
            orderId,
            type: "cancelled",
            occurredAt: new Date(),
          },
        });
      });
      await ready;

      const marking = new MarkFulfillmentShipped(
        deps(new PrismaOrderStockGate(), mails.port),
      ).execute({ tenantId, fulfillmentOrderId: id, carrierName: "Local Courier" });
      await awaitLockWaiter();
      expect((await row(id))?.status).toBe("packing_completed");
      release();
      await holder;
      const result = await marking;

      expect(result.ok).toBe(false);
      expect(!result.ok && "refusalCode" in result.error ? result.error.refusalCode : null).toBe(
        "ORDER_NOT_OPEN",
      );
      const stored = await row(id);
      expect(stored?.status).toBe("packing_completed");
      expect(stored?.dispatchedAt).toBeNull();
      expect(stored?.manualCarrierName).toBeNull();
      expect(await prisma.outboxEntry.count({ where: { key: id } })).toBe(outboxBefore);
      expect(mails.calls).toHaveLength(0);
    });

    it("a real lock timeout aborts the attempt, then the fresh-transaction retry succeeds", async () => {
      const orderId = await seedOrder();
      const id = await seedTrackingAssigned(orderId);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const holder = runWithRlsRoleUnscoped(
        prisma,
        TABLES,
        async (tx) => {
          await lockOrderForStock(tx, tenantId, orderId);
          locked();
          await released;
        },
        LONG,
      );
      await Promise.race([holding, holder]);
      let timeouts = 0;
      // The first attempt hits the (short) lock timeout; the holder is released then, so the retry gets the lock.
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

      const result = await PRODUCERS[0]?.run(deps(new ReleasingGate({ lockTimeoutMs: 300 })), id);

      expect(timeouts).toBe(1);
      expect(result?.ok).toBe(true);
      const stored = await row(id);
      expect(stored?.status).toBe("shipment_dispatched");
      expect(stored?.dispatchedAt).toEqual(clock.now());
    });

    it("a dispatch whose save fails after the lock leaves status, marker and outbox rows unchanged", async () => {
      const orderId = await seedOrder();
      const id = await seedTrackingAssigned(orderId);
      const failing = repository();
      const base = deps();
      const failingRepo = Object.create(failing) as typeof failing;
      failingRepo.save = async (order, tenant, tx) => {
        await failing.save(order, tenant, tx);
        throw new Error("save failed after write");
      };
      const outboxBefore = await prisma.outboxEntry.count({ where: { key: id } });

      await expect(
        new AdvanceFulfillment({ ...base, fulfillmentOrders: failingRepo }).execute({
          tenantId,
          fulfillmentOrderId: id,
          toStatus: "shipment_dispatched",
        }),
      ).rejects.toThrow("save failed after write");

      const stored = await row(id);
      expect(stored?.status).toBe("tracking_assigned");
      expect(stored?.dispatchedAt).toBeNull();
      expect(await prisma.outboxEntry.count({ where: { key: id } })).toBe(outboxBefore);
    });
  },
);
