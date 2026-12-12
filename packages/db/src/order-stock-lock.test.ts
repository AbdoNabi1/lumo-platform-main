import { describe, expect, it, vi } from "vitest";
import {
  lockOrderForStock,
  ORDER_NOT_OPEN_EVENT_TYPES,
  ORDER_STOCK_LOCK_TIMEOUT_MS,
} from "./order-stock-lock";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";

interface Recorded {
  readonly kind: "execute" | "query";
  readonly sql: string;
  readonly values: readonly unknown[];
}

/** Recording fake `tx`: `queryResults` answers the `$queryRaw` calls in order. */
function recordingTx(queryResults: readonly unknown[][]) {
  const calls: Recorded[] = [];
  const queue = [...queryResults];
  const tx = {
    $executeRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind: "execute", sql: strings.join("?"), values });
      return Promise.resolve(0);
    }),
    $queryRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind: "query", sql: strings.join("?"), values });
      return Promise.resolve(queue.shift() ?? []);
    }),
  };
  return { tx, calls };
}

describe("ORDER_NOT_OPEN_EVENT_TYPES", () => {
  it("is exactly cancelled + closed", () => {
    expect.hasAssertions();
    expect([...ORDER_NOT_OPEN_EVENT_TYPES]).toEqual(["cancelled", "closed"]);
  });
});

describe("lockOrderForStock", () => {
  it("runs scope -> lock_timeout -> SELECT … FOR UPDATE -> events read, in that order", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([[{ id: ORDER }], [{ n: 0n }]]);
    const result = await lockOrderForStock(tx as never, TENANT, ORDER);
    expect(result).toEqual({ exists: true, open: true });
    expect(calls.map((call) => call.kind)).toEqual(["execute", "execute", "query", "query"]);
    expect(calls[0]?.sql).toBe("SELECT set_config('app.tenant_id', ?, true)");
    expect(calls[0]?.values).toEqual([TENANT]);
    expect(calls[1]?.sql).toBe("SELECT set_config('lock_timeout', ?, true)");
    expect(calls[1]?.values).toEqual([String(ORDER_STOCK_LOCK_TIMEOUT_MS)]);
    expect(ORDER_STOCK_LOCK_TIMEOUT_MS).toBe(15_000);
    expect(calls[2]?.sql).toContain('FROM "orders"."orders"');
    expect(calls[2]?.sql).toContain("FOR UPDATE");
    expect(calls[3]?.sql).toContain('FROM "orders"."order_events"');
  });

  it("carries an explicit tenant predicate in both raw statements, with every value bound", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);
    await lockOrderForStock(tx as never, TENANT, ORDER);
    const lock = calls[2];
    const events = calls[3];
    expect(lock?.sql).toMatch(/"tenant_id" = \? AND "id" = \?::uuid/);
    expect(lock?.values).toEqual([TENANT, ORDER]);
    expect(events?.sql).toMatch(/"tenant_id" = \? AND "order_id" = \?::uuid/);
    expect(events?.values).toEqual([TENANT, ORDER, ["cancelled", "closed"]]);
    for (const call of calls) {
      expect(call.sql).not.toContain(TENANT);
      expect(call.sql).not.toContain(ORDER);
    }
  });

  it("a non-UUID order id returns {exists:false, open:false} with NO statement", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([]);
    for (const id of ["", "not-a-uuid", "00000000-0000-4000-8000-00000000000", `${ORDER}x`]) {
      expect(await lockOrderForStock(tx as never, TENANT, id)).toEqual({
        exists: false,
        open: false,
      });
    }
    expect(calls).toEqual([]);
  });

  it("an order of another tenant (no row) is {exists:false, open:false} and no events read", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([[]]);
    expect(await lockOrderForStock(tx as never, TENANT, ORDER)).toEqual({
      exists: false,
      open: false,
    });
    expect(calls.map((call) => call.kind)).toEqual(["execute", "execute", "query"]);
  });

  it("a cancelled or closed event makes the order not open (count as number or bigint)", async () => {
    expect.hasAssertions();
    for (const n of [1, 2n]) {
      const { tx } = recordingTx([[{ id: ORDER }], [{ n }]]);
      expect(await lockOrderForStock(tx as never, TENANT, ORDER)).toEqual({
        exists: true,
        open: false,
      });
    }
  });

  it("accepts an upper-case UUID", async () => {
    expect.hasAssertions();
    const { tx } = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);
    expect(await lockOrderForStock(tx as never, TENANT, ORDER.toUpperCase())).toEqual({
      exists: true,
      open: true,
    });
  });

  it("the lock timeout is injectable (short timeout for tests)", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);
    await lockOrderForStock(tx as never, TENANT, ORDER, { lockTimeoutMs: 200 });
    expect(calls[1]?.values).toEqual(["200"]);
  });

  it("a lock failure (e.g. lock_timeout 55P03) propagates and reads no events", async () => {
    expect.hasAssertions();
    const calls: string[] = [];
    const tx = {
      $executeRaw: vi.fn(() => Promise.resolve(0)),
      $queryRaw: vi.fn((strings: TemplateStringsArray) => {
        calls.push(strings.join("?"));
        return Promise.reject(new Error("canceling statement due to lock timeout"));
      }),
    };
    await expect(lockOrderForStock(tx as never, TENANT, ORDER)).rejects.toThrow(/lock timeout/);
    expect(calls).toHaveLength(1);
  });
});
