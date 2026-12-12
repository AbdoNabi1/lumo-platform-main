import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "./client";
import { lockOrderForStock } from "./order-stock-lock";
import { PrismaUnitOfWork } from "./prisma-repository";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsRoleUnscoped,
  setRlsProbeRole,
} from "./testing";

/**
 * Wave 3b-1b-1 / T1 — `lockOrderForStock` on REAL PostgreSQL (CI only: the job `Migrations + Prisma repository
 * integration` sets `DATABASE_URL_TEST`; skipped everywhere else, so a skipped run proves nothing).
 *
 * Every case runs as the throwaway NOBYPASSRLS probe role with `app.tenant_id` initially UNSET
 * (`runWithRlsRoleUnscoped`, `PrismaUnitOfWork`): the helper must scope the transaction itself, which a pre-scoped
 * transaction (`runWithRlsEnforced`) would hide. Waiting is observed through `pg_stat_activity` and explicit promises —
 * never a sleep — and the timeout case injects a short `lock_timeout`, so no case waits on the 15 s production value.
 * Holders run with an explicit 30 s transaction timeout, because Prisma's default (5 s) would end a long lock test.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
] as const;
const LONG = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The SQLSTATE a Prisma-wrapped Postgres failure carries (`meta.code` of a P2010, a bare code, or the message). */
function sqlstateOf(error: unknown): string | null {
  const text = JSON.stringify(error, Object.getOwnPropertyNames(error as object));
  return /55P03|lock timeout/i.test(text) ? "55P03" : null;
}

describe.runIf(Boolean(databaseUrl))("lockOrderForStock (integration)", () => {
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  let prisma: Database;
  const tenants: string[] = [];
  let tenantA = "";
  let tenantB = "";
  let orderA = "";

  async function seedOrder(tenantId: string): Promise<string> {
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

  async function seedEvent(tenantId: string, orderId: string, type: string): Promise<void> {
    await prisma.orderEvent.create({
      data: { id: crypto.randomUUID(), tenantId, orderId, type, occurredAt: new Date() },
    });
  }

  /** A transaction that takes the order lock and keeps it until `release()` (then commits). */
  async function hold(tenantId: string, orderId: string) {
    const locked = deferred();
    const release = deferred();
    const done = runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      async (tx) => {
        await lockOrderForStock(tx, tenantId, orderId);
        locked.resolve();
        await release.promise;
      },
      LONG,
    );
    // a holder that fails before locking must surface its error instead of hanging the test
    await Promise.race([locked.promise, done]);
    return { release: release.resolve, done };
  }

  /** A transaction that tries to take the lock; `backendPid` resolves once its connection is known. */
  function wait(tenantId: string, orderId: string, lockTimeoutMs?: number) {
    const pid = deferred<number>();
    const result = runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      async (tx) => {
        const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
        pid.resolve(rows[0]?.pid ?? -1);
        return lockOrderForStock(
          tx,
          tenantId,
          orderId,
          lockTimeoutMs === undefined ? {} : { lockTimeoutMs },
        );
      },
      LONG,
    );
    return { result, backendPid: pid.promise };
  }

  /** Polls `pg_stat_activity` until the backend is blocked on a heavyweight lock. */
  async function untilBlocked(pid: number): Promise<void> {
    await vi.waitFor(
      async () => {
        const rows = await prisma.$queryRaw<{ n: number | bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE pid = ${pid}::int AND wait_event_type = 'Lock'`;
        expect(Number(rows[0]?.n)).toBe(1);
      },
      { timeout: 10_000, interval: 25 },
    );
  }

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
  });

  beforeEach(async () => {
    expect.hasAssertions();
    tenantA = `tenant-itest-lock-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-lock-b-${crypto.randomUUID()}`;
    tenants.push(tenantA, tenantB);
    orderA = await seedOrder(tenantA);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await prisma.orderEvent.deleteMany({ where: { tenantId } });
      await prisma.order.deleteMany({ where: { tenantId } });
    }
    await prisma.$disconnect();
  });

  it("L1: a second transaction BLOCKS on the order row until the first commits, then proceeds in order", async () => {
    const events: string[] = [];
    const holder = await hold(tenantA, orderA);
    events.push("first:locked");

    const waiter = wait(tenantA, orderA);
    let waiterSettled = false;
    void waiter.result.then(() => {
      waiterSettled = true;
    });
    await untilBlocked(await waiter.backendPid);
    expect(waiterSettled).toBe(false);

    events.push("first:release");
    holder.release();
    await holder.done;
    expect(await waiter.result).toEqual({ exists: true, open: true });
    events.push("second:locked");
    expect(events).toEqual(["first:locked", "first:release", "second:locked"]);
  });

  it("L2: another tenant's order is not found and its row is never locked", async () => {
    const holder = await hold(tenantA, orderA);
    // tenant B asks for tenant A's order while A's transaction holds it: it must NOT queue behind the lock. A short
    // lock_timeout turns an accidental wait into a failure here instead of a hang.
    const result = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      (tx) => lockOrderForStock(tx, tenantB, orderA, { lockTimeoutMs: 500 }),
      LONG,
    );
    expect(result).toEqual({ exists: false, open: false });
    holder.release();
    await holder.done;
    // the row is still A's, still lockable by A
    const again = await runWithRlsRoleUnscoped(prisma, TABLES, (tx) =>
      lockOrderForStock(tx, tenantA, orderA),
    );
    expect(again).toEqual({ exists: true, open: true });
  });

  it("L3: a cancellation committed while we waited is seen (the events are read AFTER the lock)", async () => {
    const canceller = deferred();
    const cancelled = deferred();
    // an Orders-style cancellation: updates the order row (taking its lock) and appends the event
    const cancelling = prisma.$transaction(
      async (tx) => {
        await tx.order.update({ where: { id: orderA }, data: { version: { increment: 1 } } });
        await tx.orderEvent.create({
          data: {
            id: crypto.randomUUID(),
            tenantId: tenantA,
            orderId: orderA,
            type: "cancelled",
            occurredAt: new Date(),
          },
        });
        cancelled.resolve();
        await canceller.promise;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await Promise.race([cancelled.promise, cancelling]);

    const waiter = wait(tenantA, orderA);
    await untilBlocked(await waiter.backendPid);
    canceller.resolve();
    await cancelling;

    expect(await waiter.result).toEqual({ exists: true, open: false });
  });

  it.each(["cancelled", "closed"])(
    "L3: a committed %s event makes the order not open",
    async (type) => {
      await seedEvent(tenantA, orderA, type);
      const result = await runWithRlsRoleUnscoped(prisma, TABLES, (tx) =>
        lockOrderForStock(tx, tenantA, orderA),
      );
      expect(result).toEqual({ exists: true, open: false });
    },
  );

  it("L3: other lifecycle events leave the order open; an unknown order does not exist", async () => {
    await seedEvent(tenantA, orderA, "paid");
    const [open, missing, notUuid] = await runWithRlsRoleUnscoped(prisma, TABLES, async (tx) => [
      await lockOrderForStock(tx, tenantA, orderA),
      await lockOrderForStock(tx, tenantA, crypto.randomUUID()),
      await lockOrderForStock(tx, tenantA, "not-a-uuid"),
    ]);
    expect(open).toEqual({ exists: true, open: true });
    expect(missing).toEqual({ exists: false, open: false });
    expect(notUuid).toEqual({ exists: false, open: false });
  });

  it("L4: a short injected lock_timeout makes the waiter fail with 55P03, rolls it back cleanly and leaves the lock usable", async () => {
    const holder = await hold(tenantA, orderA);

    const failure: unknown = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      (tx) => lockOrderForStock(tx, tenantA, orderA, { lockTimeoutMs: 200 }),
      LONG,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(failure).not.toBeNull();
    expect(sqlstateOf(failure)).toBe("55P03");

    // the failed waiter's connection was returned in a clean state, and the holder is unaffected
    expect(await prisma.$queryRaw`SELECT 1 AS ok`).toEqual([{ ok: 1 }]);
    holder.release();
    await holder.done;
    const retried = await runWithRlsRoleUnscoped(prisma, TABLES, (tx) =>
      lockOrderForStock(tx, tenantA, orderA, { lockTimeoutMs: 200 }),
    );
    expect(retried).toEqual({ exists: true, open: true });
  });

  it("L5: locking the same order twice inside one transaction is a no-op (no self-block)", async () => {
    const [first, second] = await runWithRlsRoleUnscoped(prisma, TABLES, async (tx) => [
      await lockOrderForStock(tx, tenantA, orderA, { lockTimeoutMs: 300 }),
      await lockOrderForStock(tx, tenantA, orderA, { lockTimeoutMs: 300 }),
    ]);
    expect(first).toEqual({ exists: true, open: true });
    expect(second).toEqual(first);
  });

  it("L6: works in a PrismaUnitOfWork transaction that never set a tenant, under the enforcing role", async () => {
    const outcome = await new PrismaUnitOfWork(prisma, LONG).run(async (tx) => {
      await setRlsProbeRole(tx);
      const scopeBefore = await tx.$queryRaw<
        { scope: string | null }[]
      >`SELECT current_setting('app.tenant_id', true) AS scope`;
      // control: with the tenant unset the enforcing role cannot even see the order
      const visibleBefore = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "orders"."orders" WHERE "tenant_id" = ${tenantA} AND "id" = ${orderA}::uuid`;
      const lock = await lockOrderForStock(tx, tenantA, orderA);
      const scopeAfter = await tx.$queryRaw<
        { scope: string | null }[]
      >`SELECT current_setting('app.tenant_id', true) AS scope`;
      return { scopeBefore, visibleBefore, lock, scopeAfter };
    });

    expect([null, ""]).toContain(outcome.scopeBefore[0]?.scope ?? null);
    expect(outcome.visibleBefore).toEqual([]);
    expect(outcome.lock).toEqual({ exists: true, open: true });
    expect(outcome.scopeAfter[0]?.scope).toBe(tenantA);
  });
});
