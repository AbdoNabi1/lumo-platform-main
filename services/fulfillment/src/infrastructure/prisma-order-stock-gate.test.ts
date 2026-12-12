import { describe, expect, it, vi } from "vitest";
import { PrismaOrderStockGate } from "./prisma-order-stock-gate";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";

interface Recorded {
  readonly kind: "execute" | "query";
  readonly sql: string;
  readonly values: readonly unknown[];
}

function recordingTx(queryResults: readonly unknown[][] = []) {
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

describe("PrismaOrderStockGate", () => {
  it("scope sets the tenant on the transaction with a bound parameter, and nothing else", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx();

    await new PrismaOrderStockGate().scope(TENANT, tx);

    expect(calls).toEqual([
      { kind: "execute", sql: "SELECT set_config('app.tenant_id', ?, true)", values: [TENANT] },
    ]);
  });

  it("lock takes the Orders row FOR UPDATE under an explicit tenant predicate, then reads openness", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);

    const state = await new PrismaOrderStockGate().lock(ORDER, TENANT, tx);

    expect(state).toEqual({ exists: true, open: true });
    const select = calls.find((call) => call.sql.includes("FOR UPDATE"));
    expect(select?.sql).toContain('"tenant_id" = ?');
    expect(select?.values).toContain(TENANT);
    expect(select?.values).toContain(ORDER);
  });

  it("reports a cancelled/closed order as not open (read under the lock)", async () => {
    expect.hasAssertions();
    const { tx } = recordingTx([[{ id: ORDER }], [{ n: 1 }]]);

    expect(await new PrismaOrderStockGate().lock(ORDER, TENANT, tx)).toEqual({
      exists: true,
      open: false,
    });
  });

  it("a non-UUID order reference names no order: exists:false and NO statement", async () => {
    expect.hasAssertions();
    const { tx, calls } = recordingTx();

    const state = await new PrismaOrderStockGate().lock("legacy-order-1", TENANT, tx);

    expect(state).toEqual({ exists: false, open: false });
    expect(calls).toEqual([]);
  });

  it("passes the injected lock timeout through (test seam), default otherwise", async () => {
    expect.hasAssertions();
    const short = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);
    const normal = recordingTx([[{ id: ORDER }], [{ n: 0 }]]);

    await new PrismaOrderStockGate({ lockTimeoutMs: 250 }).lock(ORDER, TENANT, short.tx);
    await new PrismaOrderStockGate().lock(ORDER, TENANT, normal.tx);

    const timeoutOf = (calls: readonly Recorded[]) =>
      calls.find((call) => call.sql.includes("lock_timeout"))?.values[0];
    expect(timeoutOf(short.calls)).toBe("250");
    expect(timeoutOf(normal.calls)).toBe("15000");
  });
});
