import { beforeEach, describe, expect, it, vi } from "vitest";
import { AcceptItems } from "./accept-items.use-case";
import { ReturnStockRefusedError, type ReturnOrdersPort, type ReturnStockPort } from "./ports";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { ReturnRefusalError } from "../domain/errors";
import { ConcurrencyError } from "@platform/utils";
import { RefundDecision } from "../domain/value-objects/refund-decision";
import { InMemoryReturnOrders } from "../infrastructure/in-memory-return-orders";
import { ReturnRequestMapper } from "../infrastructure/return-request.mapper";
import {
  lifecycleHarness,
  HARNESS_TENANT,
  HARNESS_RETURN,
  HARNESS_ORDER,
  HARNESS_LINE_A,
  HARNESS_LINE_B,
  HARNESS_PRODUCT,
  HARNESS_STAFF,
} from "../testing/lifecycle-harness";

const input = {
  tenantId: HARNESS_TENANT,
  returnId: HARNESS_RETURN,
  actorId: HARNESS_STAFF,
  items: [
    { orderItemRef: HARNESS_LINE_A, disposition: "discard" },
    { orderItemRef: HARNESS_LINE_B, disposition: "discard" },
  ],
};
const restockInput = {
  ...input,
  items: [
    { orderItemRef: HARNESS_LINE_A, disposition: "restock" },
    { orderItemRef: HARNESS_LINE_B, disposition: "discard" },
  ],
};
async function setup(
  stage:
    | "inspection_completed"
    | "package_received"
    | "legacy_accepted"
    | "legacy_incomplete" = "inspection_completed",
  quantityA = 2,
) {
  const h = lifecycleHarness();
  if (stage === "legacy_accepted") await h.seedLegacy("items_accepted");
  else if (stage === "legacy_incomplete") await h.seedLegacy("inspection_completed");
  else await h.seed(stage);
  const orders = new InMemoryReturnOrders();
  orders.seed(HARNESS_TENANT, HARNESS_ORDER, [
    {
      orderItemRef: HARNESS_LINE_A,
      productRef: HARNESS_PRODUCT,
      variantRef: null,
      quantity: quantityA,
    },
    { orderItemRef: HARNESS_LINE_B, productRef: HARNESS_PRODUCT, variantRef: null, quantity: 3 },
  ]);
  const apply = vi.fn<ReturnStockPort["apply"]>(async () => ({
    ok: false as const,
    refusal: { code: "RESTOCK_UNAVAILABLE" as const },
  }));
  const stock = { apply, preview: vi.fn() };
  const useCase = new AcceptItems({ ...h.deps, orders, stock });
  return { h, orders, stock, useCase };
}
function code(result: { ok: boolean; error?: { code: string } }): string | undefined {
  return result.error?.code;
}

describe("AcceptItems", () => {
  beforeEach(() => expect.hasAssertions());
  it("commits a non-stock decision, rehydrates it, and replays before stale validation without calling stock", async () => {
    const h = lifecycleHarness();
    await h.seed("inspection_completed");
    const orders = new InMemoryReturnOrders();
    orders.seed(HARNESS_TENANT, HARNESS_ORDER, [
      { orderItemRef: HARNESS_LINE_A, productRef: HARNESS_PRODUCT, variantRef: null, quantity: 2 },
      { orderItemRef: HARNESS_LINE_B, productRef: HARNESS_PRODUCT, variantRef: null, quantity: 3 },
    ]);
    const apply = vi.fn();
    const useCase = new AcceptItems({ ...h.deps, orders, stock: { apply, preview: vi.fn() } });
    const first = await useCase.execute(input);
    expect(first.ok).toBe(true);
    if (!first.ok) throw first.error;
    expect(first.value).toMatchObject({ status: "items_accepted", replay: false });
    expect(first.value.lines).toHaveLength(2);
    expect((await h.load()).acceptDecision?.intentDigest).toBeDefined();
    const replay = await useCase.execute({ ...input, expectedVersion: 0 });
    expect(replay.ok && replay.value.replay).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });
  it("rejects blank actors before reading", async () => {
    const x = await setup();
    const spy = vi.spyOn(x.h.repository, "findById");
    expect(code(await x.useCase.execute({ ...input, actorId: " \n" }))).toBe("VALIDATION");
    expect(spy).not.toHaveBeenCalled();
  });
  it("rejects a missing return", async () => {
    const x = await setup();
    expect(
      code(await x.useCase.execute({ ...input, returnId: "0000000a-0000-4000-8000-0000000000aa" })),
    ).toBe("NOT_FOUND");
  });
  it("peeks before the order lock and reloads afterward", async () => {
    const x = await setup();
    const trace: string[] = [];
    const read = x.h.repository.findById.bind(x.h.repository);
    vi.spyOn(x.h.repository, "findById").mockImplementation(async (...args) => {
      trace.push("read");
      return read(...args);
    });
    const lock = x.orders.lockAndReadInTx.bind(x.orders);
    vi.spyOn(x.orders, "lockAndReadInTx").mockImplementation(async (...args) => {
      trace.push("lock");
      return lock(...args);
    });
    await x.useCase.execute(input);
    expect(trace.slice(0, 3)).toEqual(["read", "lock", "read"]);
  });
  it("conflicts when the recorded intent differs", async () => {
    const x = await setup();
    await x.useCase.execute(input);
    expect(code(await x.useCase.execute(restockInput))).toBe("RETURN_DECISION_CONFLICT");
  });
  it("conflicts on old accepted records without proof", async () => {
    const x = await setup("legacy_accepted");
    expect(code(await x.useCase.execute(input))).toBe("RETURN_DECISION_CONFLICT");
  });
  it("rejects stale fresh decisions", async () => {
    const x = await setup();
    expect(code(await x.useCase.execute({ ...input, expectedVersion: 0 }))).toBe("RETURN_STALE");
  });
  it("refuses incomplete evidence before stock", async () => {
    const x = await setup("legacy_incomplete");
    expect(code(await x.useCase.execute(restockInput))).toBe("RETURN_EVIDENCE_MISSING");
    expect(x.stock.apply).not.toHaveBeenCalled();
  });
  it("refuses incomplete disposition coverage before stock", async () => {
    const x = await setup();
    expect(
      code(await x.useCase.execute({ ...restockInput, items: [restockInput.items[0]!] })),
    ).toBe("VALIDATION");
    expect(x.stock.apply).not.toHaveBeenCalled();
  });
  it("refuses duplicate canonical line IDs", async () => {
    const x = await setup();
    expect(
      code(
        await x.useCase.execute({
          ...input,
          items: [
            { orderItemRef: "0000000a-0000-4000-8000-0000000000aa", disposition: "discard" },
            { orderItemRef: "0000000A-0000-4000-8000-0000000000AA", disposition: "discard" },
          ],
        }),
      ),
    ).toBe("VALIDATION");
  });
  it("refuses an extra line", async () => {
    const x = await setup();
    expect(
      code(
        await x.useCase.execute({
          ...input,
          items: [
            ...input.items,
            { orderItemRef: "0000000a-0000-4000-8000-0000000000aa", disposition: "discard" },
          ],
        }),
      ),
    ).toBe("VALIDATION");
  });
  it("refuses overcommitted target capacity with no stock call", async () => {
    const x = await setup("inspection_completed", 1);
    expect(code(await x.useCase.execute(restockInput))).toBe("RETURN_REVIEW_REQUIRED");
    expect(x.stock.apply).not.toHaveBeenCalled();
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it("maps a prewrite port refusal with no return write", async () => {
    const x = await setup();
    const save = vi.spyOn(x.h.repository, "save");
    expect(code(await x.useCase.execute(restockInput))).toBe("RESTOCK_UNAVAILABLE");
    expect(save).not.toHaveBeenCalled();
  });
  it("maps a thrown late stock refusal after rollback", async () => {
    const x = await setup();
    let balance = 0;
    x.stock.apply.mockImplementationOnce(async (_request, tx) => {
      balance += 1;
      (tx as { onRollback(fn: () => void): void }).onRollback(() => {
        balance -= 1;
      });
      throw new ReturnStockRefusedError(
        new ReturnRefusalError("RESTOCK_REVIEW_REQUIRED", "late", { details: { lines: [] } }),
      );
    });
    expect(code(await x.useCase.execute(restockInput))).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(balance).toBe(0);
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it("rejects malformed success instead of recording a decision", async () => {
    const x = await setup();
    x.stock.apply.mockImplementationOnce(async () => ({ ok: true, lines: [] }) as never);
    await expect(x.useCase.execute(restockInput)).rejects.toThrow(/Invalid stock port/);
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it("rejects non-stock outcomes carrying stock row identities", async () => {
    const x = await setup();
    x.stock.apply.mockImplementationOnce(
      async () =>
        ({
          ok: true,
          lines: [
            {
              orderItemRef: HARNESS_LINE_A,
              disposition: "restock",
              requestedQuantity: 2,
              appliedQuantity: 0,
              outcome: "no_recorded_deduction",
              itemId: null,
              warehouseId: null,
            },
            {
              orderItemRef: HARNESS_LINE_B,
              disposition: "discard",
              requestedQuantity: 3,
              appliedQuantity: 0,
              outcome: "no_stock_effect",
              itemId: HARNESS_LINE_A,
              warehouseId: HARNESS_LINE_B,
            },
          ],
        }) as never,
    );
    await expect(x.useCase.execute(restockInput)).rejects.toThrow(/Invalid stock port/);
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it.each([
    [
      "absence with row",
      { outcome: "no_recorded_deduction", itemId: HARNESS_LINE_A, warehouseId: HARNESS_LINE_B },
      false,
    ],
    ["unpaired row", { outcome: "capped", itemId: HARNESS_LINE_A, warehouseId: null }, false],
    ["chosen row disappears", { outcome: "capped", itemId: null, warehouseId: null }, true],
    [
      "wrong chosen row",
      { outcome: "capped", itemId: HARNESS_LINE_B, warehouseId: HARNESS_LINE_B },
      true,
    ],
  ])("throws and rolls back impossible stock success: %s", async (_name, corrupt, chosen) => {
    const x = await setup();
    const save = vi.spyOn(x.h.repository, "save");
    let effect = 0;
    x.stock.apply.mockImplementationOnce(async (_request, tx) => {
      effect++;
      (tx as { onRollback(fn: () => void): void }).onRollback(() => {
        effect--;
      });
      return {
        ok: true,
        lines: [
          {
            orderItemRef: HARNESS_LINE_A,
            disposition: "restock",
            requestedQuantity: 2,
            appliedQuantity: 0,
            ...corrupt,
          },
          {
            orderItemRef: HARNESS_LINE_B,
            disposition: "discard",
            requestedQuantity: 3,
            appliedQuantity: 0,
            outcome: "no_stock_effect",
            itemId: null,
            warehouseId: null,
          },
        ],
      } as never;
    });
    const request = chosen
      ? {
          ...restockInput,
          items: [{ ...restockInput.items[0]!, itemId: HARNESS_LINE_A }, restockInput.items[1]!],
        }
      : restockInput;
    await expect(x.useCase.execute(request)).rejects.toThrow(/Invalid stock port/);
    expect(effect).toBe(0);
    expect(save).not.toHaveBeenCalled();
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it("throws and rolls back conflicting warehouses for the same returned item", async () => {
    const x = await setup();
    const save = vi.spyOn(x.h.repository, "save");
    let effect = 0;
    x.stock.apply.mockImplementationOnce(async (_request, tx) => {
      effect++;
      (tx as { onRollback(fn: () => void): void }).onRollback(() => {
        effect--;
      });
      return {
        ok: true,
        lines: [
          {
            orderItemRef: HARNESS_LINE_A,
            disposition: "restock",
            requestedQuantity: 2,
            appliedQuantity: 2,
            outcome: "restocked",
            itemId: HARNESS_LINE_A,
            warehouseId: HARNESS_LINE_A,
          },
          {
            orderItemRef: HARNESS_LINE_B,
            disposition: "restock",
            requestedQuantity: 3,
            appliedQuantity: 1,
            outcome: "capped",
            itemId: HARNESS_LINE_A,
            warehouseId: HARNESS_LINE_B,
          },
        ],
      };
    });
    await expect(
      x.useCase.execute({
        ...input,
        items: input.items.map((item) => ({ ...item, disposition: "restock" })),
      }),
    ).rejects.toThrow(/Invalid stock port/);
    expect(effect).toBe(0);
    expect(save).not.toHaveBeenCalled();
    expect((await x.h.load()).status.value).toBe("inspection_completed");
  });
  it.each([
    ["unchosen exhausted", null, null, false],
    ["chosen shared pool exhausted", HARNESS_LINE_A, HARNESS_LINE_B, true],
  ])("accepts valid capped zero: %s", async (_name, itemId, warehouseId, chosen) => {
    const x = await setup();
    x.stock.apply.mockResolvedValueOnce({
      ok: true,
      lines: [
        {
          orderItemRef: HARNESS_LINE_A,
          disposition: "restock",
          requestedQuantity: 2,
          appliedQuantity: 0,
          outcome: "capped",
          itemId,
          warehouseId,
        },
        {
          orderItemRef: HARNESS_LINE_B,
          disposition: "discard",
          requestedQuantity: 3,
          appliedQuantity: 0,
          outcome: "no_stock_effect",
          itemId: null,
          warehouseId: null,
        },
      ],
    });
    const request = chosen
      ? {
          ...restockInput,
          items: [{ ...restockInput.items[0]!, itemId: HARNESS_LINE_A }, restockInput.items[1]!],
        }
      : restockInput;
    expect((await x.useCase.execute(request)).ok).toBe(true);
  });
  it("records a stock result in persisted line order and replays it", async () => {
    const x = await setup();
    const outcomes = [
      {
        orderItemRef: HARNESS_LINE_A,
        disposition: "restock",
        requestedQuantity: 2,
        appliedQuantity: 1,
        outcome: "capped",
        itemId: "0000000a-0000-4000-8000-0000000000aa",
        warehouseId: "0000000b-0000-4000-8000-0000000000bb",
      },
      {
        orderItemRef: HARNESS_LINE_B,
        disposition: "discard",
        requestedQuantity: 3,
        appliedQuantity: 0,
        outcome: "no_stock_effect",
        itemId: null,
        warehouseId: null,
      },
    ];
    x.stock.apply.mockImplementationOnce(async () => ({ ok: true, lines: outcomes }) as never);
    const first = await x.useCase.execute(restockInput);
    expect(first.ok && first.value.lines).toEqual(outcomes);
    const replay = await x.useCase.execute(restockInput);
    expect(replay.ok && replay.value.lines).toEqual(outcomes);
    expect(x.stock.apply).toHaveBeenCalledTimes(1);
  });
  /**
   * Wraps the unit of work so the commit state and the transaction object are RECORDED, and builds an AcceptItems whose
   * notification channels record that state when they fire. Assertions are made OUTSIDE the callbacks, because
   * `notifyBestEffort` swallows anything a channel throws.
   */
  function observed(x: Awaited<ReturnType<typeof setup>>) {
    const original = x.h.deps.unitOfWork;
    const state = { committed: false, runs: 0, txs: [] as unknown[] };
    const unitOfWork = {
      run: async <T>(tenantId: string, work: (tx: unknown) => Promise<T>) => {
        state.committed = false;
        state.runs += 1;
        const result = await original.run(tenantId, (tx) => {
          state.txs.push(tx);
          return work(tx);
        });
        state.committed = true;
        return result;
      },
    };
    const fired: { channel: string; status: string; committed: boolean }[] = [];
    const useCase = new AcceptItems({
      ...x.h.deps,
      unitOfWork,
      orders: x.orders,
      stock: x.stock,
      ordersPort: {
        reportReturnOutcome: async (_orderRef, status) => {
          fired.push({ channel: "orders", status, committed: state.committed });
        },
      },
      notifications: {
        notify: async (_orderRef, status) => {
          fired.push({ channel: "notifications", status, committed: state.committed });
        },
      },
    });
    return { state, fired, useCase };
  }
  const mixedOutcomes = [
    {
      orderItemRef: HARNESS_LINE_A,
      disposition: "restock",
      requestedQuantity: 2,
      appliedQuantity: 2,
      outcome: "restocked",
      itemId: "0000000a-0000-4000-8000-0000000000aa",
      warehouseId: "0000000b-0000-4000-8000-0000000000bb",
    },
    {
      orderItemRef: HARNESS_LINE_B,
      disposition: "discard",
      requestedQuantity: 3,
      appliedQuantity: 0,
      outcome: "no_stock_effect",
      itemId: null,
      warehouseId: null,
    },
  ];
  it("notifies exactly once, after commit, and never again on replay", async () => {
    const x = await setup();
    const o = observed(x);
    expect((await o.useCase.execute(input)).ok).toBe(true);
    expect(o.fired).toEqual([
      { channel: "orders", status: "items_accepted", committed: true },
      { channel: "notifications", status: "items_accepted", committed: true },
    ]);
    const replay = await o.useCase.execute(input);
    expect(replay.ok && replay.value.replay).toBe(true);
    expect(o.fired).toHaveLength(2);
  });
  it("notifies once, after the winning attempt commits, across an optimistic retry", async () => {
    const x = await setup();
    const o = observed(x);
    vi.spyOn(x.h.repository, "save").mockRejectedValueOnce(new ConcurrencyError("race"));
    expect((await o.useCase.execute(input)).ok).toBe(true);
    expect(o.state.runs).toBe(2);
    expect(o.fired).toEqual([
      { channel: "orders", status: "items_accepted", committed: true },
      { channel: "notifications", status: "items_accepted", committed: true },
    ]);
  });
  it("never notifies when a late stock refusal rolls the decision back", async () => {
    const x = await setup();
    const o = observed(x);
    x.stock.apply.mockRejectedValueOnce(
      new ReturnStockRefusedError(
        new ReturnRefusalError("RESTOCK_REVIEW_REQUIRED", "late", { details: { lines: [] } }),
      ),
    );
    expect(code(await o.useCase.execute(restockInput))).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(o.fired).toEqual([]);
  });
  it("traces a mixed decision peek, lock, reload, capacity, stock, save on one transaction", async () => {
    const x = await setup();
    const o = observed(x);
    const repo: ReturnRequestRepository = x.h.repository;
    const orderPort: ReturnOrdersPort = x.orders;
    const trace: { step: string; tx: unknown }[] = [];
    const read = repo.findById.bind(repo);
    vi.spyOn(repo, "findById").mockImplementation(async (id, tenant, tx) => {
      trace.push({ step: "read", tx });
      return read(id, tenant, tx);
    });
    const list = repo.listByOrderTolerant.bind(repo);
    vi.spyOn(repo, "listByOrderTolerant").mockImplementation(async (order, tenant, tx) => {
      trace.push({ step: "list", tx });
      return list(order, tenant, tx);
    });
    const save = repo.save.bind(repo);
    vi.spyOn(repo, "save").mockImplementation(async (rr, tenant, tx) => {
      trace.push({ step: "save", tx });
      return save(rr, tenant, tx);
    });
    const lock = orderPort.lockAndReadInTx.bind(orderPort);
    vi.spyOn(orderPort, "lockAndReadInTx").mockImplementation(async (ref, tenant, tx) => {
      trace.push({ step: "lock", tx });
      return lock(ref, tenant, tx);
    });
    x.stock.apply.mockImplementationOnce(async (_request, tx) => {
      trace.push({ step: "apply", tx });
      return { ok: true, lines: mixedOutcomes } as never;
    });
    const result = await o.useCase.execute(restockInput);
    expect(result.ok && result.value.lines).toEqual(mixedOutcomes);
    expect(trace.map((entry) => entry.step)).toEqual([
      "read",
      "lock",
      "read",
      "list",
      "apply",
      "save",
    ]);
    expect(o.state.txs).toHaveLength(1);
    expect(trace.every((entry) => entry.tx === o.state.txs[0])).toBe(true);
  });
  it.each([
    ["incomplete evidence", "legacy_incomplete", 2, restockInput, "RETURN_EVIDENCE_MISSING"],
    ["overcommitted capacity", "inspection_completed", 1, restockInput, "RETURN_REVIEW_REQUIRED"],
    [
      "incomplete disposition coverage",
      "inspection_completed",
      2,
      { ...restockInput, items: [restockInput.items[0]!] },
      "VALIDATION",
    ],
    [
      "a stale version",
      "inspection_completed",
      2,
      { ...restockInput, expectedVersion: 0 },
      "RETURN_STALE",
    ],
  ] as const)(
    "a preflight refusal (%s) performs zero saves and zero stock applications",
    async (_name, stage, quantityA, request, expected) => {
      const x = await setup(stage, quantityA);
      const save = vi.spyOn(x.h.repository, "save");
      const outbox = x.h.outboxStore.snapshot().length;
      const o = observed(x);
      expect(code(await o.useCase.execute(request))).toBe(expected);
      expect(save).not.toHaveBeenCalled();
      expect(x.stock.apply).not.toHaveBeenCalled();
      expect(x.h.outboxStore.snapshot()).toHaveLength(outbox);
      expect(o.fired).toEqual([]);
    },
  );
  it("replays the exact stored outcomes after resolution and close, writing nothing", async () => {
    const x = await setup();
    x.stock.apply.mockResolvedValueOnce({ ok: true, lines: mixedOutcomes } as never);
    // ONE versioned request, built from the version read before acceptance and resubmitted unchanged after close.
    const original = { ...restockInput, expectedVersion: (await x.h.load()).version };
    const first = await x.useCase.execute(original);
    expect(first.ok).toBe(true);
    const accepted = await x.h.load();
    const decision = RefundDecision.create("repair");
    if (!decision.ok) throw decision.error;
    accepted.decideResolution(decision.value, x.h.ids.generate(), x.h.clock.now());
    await x.h.repository.save(accepted, HARNESS_TENANT);
    const resolved = await x.h.load();
    resolved.close(x.h.ids.generate(), x.h.clock.now());
    await x.h.repository.save(resolved, HARNESS_TENANT);
    const before = await x.h.load();
    expect(before.status.value).toBe("closed");
    expect(before.version).toBeGreaterThan(original.expectedVersion);
    const outbox = x.h.outboxStore.snapshot().length;
    const save = vi.spyOn(x.h.repository, "save");
    const o = observed(x);
    const replay = await o.useCase.execute(original);
    expect(replay.ok && replay.value).toEqual({
      returnId: HARNESS_RETURN,
      status: "closed",
      version: before.version,
      replay: true,
      lines: mixedOutcomes,
    });
    expect(save).not.toHaveBeenCalled();
    expect(x.stock.apply).toHaveBeenCalledTimes(1);
    const after = await x.h.load();
    expect(after.version).toBe(before.version);
    expect(after.attempts).toHaveLength(before.attempts.length);
    expect(x.h.outboxStore.snapshot()).toHaveLength(outbox);
    expect(o.fired).toEqual([]);
  });
  it("never replays stored evidence that contradicts the return", async () => {
    const x = await setup();
    x.stock.apply.mockResolvedValueOnce({ ok: true, lines: mixedOutcomes } as never);
    expect((await x.useCase.execute(restockInput)).ok).toBe(true);
    const row = ReturnRequestMapper.toRow(await x.h.load(), HARNESS_TENANT);
    const stored = row.decision["accept"] as Record<string, unknown>;
    x.h.repository.seedRawRow(HARNESS_TENANT, {
      ...row,
      createdAt: new Date(),
      decision: {
        accept: {
          ...stored,
          outcomes: mixedOutcomes.map((line) => ({ ...line, requestedQuantity: 99 })),
        },
      },
    } as never);
    await expect(x.useCase.execute(restockInput)).rejects.toThrow(/Corrupt return row/);
    expect(x.stock.apply).toHaveBeenCalledTimes(1);
  });
  /** The evidence T2a treats as an affirmative rejection (plus the opaque reject key beside an accept). */
  const contradictions = [
    ["a rejected approval", "approval"],
    ["a failed accept attempt without any reject key", "attempt"],
    ["a stored reject key", "reject"],
  ] as const;
  async function seedContradiction(
    x: Awaited<ReturnType<typeof setup>>,
    mode: (typeof contradictions)[number][1],
    status?: string,
  ) {
    const rr = await x.h.load();
    const row = ReturnRequestMapper.toRow(rr, HARNESS_TENANT);
    const attempts = ReturnRequestMapper.toAttemptRows(rr, HARNESS_TENANT);
    x.h.repository.seedRawRow(
      HARNESS_TENANT,
      {
        ...row,
        status: status ?? row.status,
        createdAt: new Date(),
        approval:
          mode === "approval"
            ? { approved: false, decidedAt: new Date().toISOString() }
            : row.approval,
        decision: mode === "reject" ? { ...row.decision, reject: {} } : row.decision,
      } as never,
      mode === "attempt"
        ? [
            ...attempts,
            {
              id: HARNESS_LINE_B,
              kind: "accept",
              outcome: "failed",
              occurredAt: new Date(),
              reference: null,
            },
          ]
        : attempts,
    );
  }
  it.each(contradictions)(
    "never replays a closed accept that also carries %s: corrupt row, unreadable when listed",
    async (_name, mode) => {
      const x = await setup();
      x.stock.apply.mockResolvedValueOnce({ ok: true, lines: mixedOutcomes } as never);
      expect((await x.useCase.execute(restockInput)).ok).toBe(true);
      await seedContradiction(x, mode, "closed");
      await expect(x.useCase.execute(restockInput)).rejects.toThrow(/Corrupt return row/);
      await expect(x.h.load()).rejects.toThrow(/Corrupt return row/);
      const listing = await x.h.repository.listByOrderTolerant(HARNESS_ORDER, HARNESS_TENANT);
      expect(listing.returns).toEqual([]);
      expect(listing.unreadable).toEqual([{ returnId: HARNESS_RETURN, orderRef: HARNESS_ORDER }]);
      expect(x.stock.apply).toHaveBeenCalledTimes(1);
    },
  );
  it.each(
    contradictions.flatMap(([name, mode]) => [
      ["restock", name, mode] as const,
      ["non-stock", name, mode] as const,
    ]),
  )(
    "refuses a fresh %s decision on an inspected return with %s: no stock call, save or outbox",
    async (kind, _name, mode) => {
      const x = await setup();
      await seedContradiction(x, mode);
      const save = vi.spyOn(x.h.repository, "save");
      const outbox = x.h.outboxStore.snapshot().length;
      const o = observed(x);
      const result = await o.useCase.execute(kind === "restock" ? restockInput : input);
      expect(code(result)).toBe("RETURN_REVIEW_REQUIRED");
      expect(x.stock.apply).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(x.h.outboxStore.snapshot()).toHaveLength(outbox);
      expect(o.fired).toEqual([]);
      const after = await x.h.load();
      expect(after.status.value).toBe("inspection_completed");
      expect(after.acceptDecision).toBeUndefined();
    },
  );
  it("refuses RETURN_REVIEW_REQUIRED naming the contradictory target", async () => {
    const x = await setup();
    await seedContradiction(x, "reject");
    const result = await x.useCase.execute(input);
    expect(!result.ok && (result.error as ReturnRefusalError).details).toEqual({
      orderRef: HARNESS_ORDER,
      reasons: [{ code: "CONTRADICTORY_STATUS", returnId: HARNESS_RETURN }],
    });
  });
  it("refuses restock for failed inspection before calling stock", async () => {
    const h = lifecycleHarness();
    await h.seed("package_received");
    const rr = await h.load();
    rr.recordInspection(
      { itemRef: HARNESS_LINE_A, passed: false, confirmedQuantity: 2, actorId: HARNESS_STAFF },
      "event-a",
      new Date(),
    );
    rr.recordInspection(
      { itemRef: HARNESS_LINE_B, passed: true, confirmedQuantity: 3, actorId: HARNESS_STAFF },
      "event-b",
      new Date(),
    );
    await h.repository.save(rr, HARNESS_TENANT);
    const x = await setup();
    const useCase = new AcceptItems({ ...h.deps, orders: x.orders, stock: x.stock });
    expect(code(await useCase.execute(restockInput))).toBe("VALIDATION");
    expect(x.stock.apply).not.toHaveBeenCalled();
  });
  it("retries optimistic conflicts against a fresh read", async () => {
    const x = await setup();
    const save = vi.spyOn(x.h.repository, "save");
    save.mockRejectedValueOnce(new ConcurrencyError("race"));
    const read = vi.spyOn(x.h.repository, "findById");
    const result = await x.useCase.execute(input);
    expect(result.ok).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(4);
  });
});
