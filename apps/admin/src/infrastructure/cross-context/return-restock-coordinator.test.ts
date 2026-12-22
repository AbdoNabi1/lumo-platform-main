import { beforeEach, describe, expect, it, vi } from "vitest";
import { RestockRefusalError } from "@platform/inventory";
import type { RestockReturnedItemsResult } from "@platform/inventory";
import {
  isCoherentStockOutcomes,
  ReturnStockRefusedError,
  type ReturnStockRequest,
} from "@platform/returns";
import { ValidationError } from "@platform/utils";
import { ReturnRestockCoordinator } from "./return-restock-coordinator";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const TX = { tx: true };
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORDER = id(0xf1);
const RETURN = id(0x601);
const P1 = id(0x01);
const P2 = id(0x02);
const V1 = id(0x11);
const LINE_A = id(0xa1);
const LINE_B = id(0xa2);
const LINE_C = id(0xa3);
const ITEM_1 = id(0x201);
const ITEM_2 = id(0x202);
const W1 = id(0x101);
const W2 = id(0x102);

type Line = ReturnStockRequest["lines"][number];
const lineA: Line = {
  orderItemRef: LINE_A,
  productRef: P1,
  variantRef: V1,
  quantity: 2,
  disposition: "restock",
  itemId: null,
};
const lineB: Line = {
  orderItemRef: LINE_B,
  productRef: P1,
  variantRef: V1,
  quantity: 1,
  disposition: "restock",
  itemId: null,
};
const lineC: Line = {
  orderItemRef: LINE_C,
  productRef: P2,
  variantRef: null,
  quantity: 3,
  disposition: "discard",
  itemId: null,
};

const request = (
  lines: readonly Line[],
  over: Partial<ReturnStockRequest> = {},
): ReturnStockRequest => ({
  tenantId: TENANT,
  returnId: RETURN,
  orderRef: ORDER,
  orderRefAliases: [ORDER],
  actorId: "staff-1",
  lines,
  orderLineIdentities: [
    { productId: P1, variantId: V1 },
    { productId: P2, variantId: null },
  ],
  ...over,
});

interface Scenario {
  lock?: { exists: boolean; open: boolean };
  orderMissing?: boolean;
  pending?: { id: string; dispatchedAt: Date }[];
  restock?: (input: {
    lines: readonly { lineRef: string }[];
  }) =>
    | Promise<{ ok: true; value: RestockReturnedItemsResult } | { ok: false; error: Error }>
    | { ok: true; value: RestockReturnedItemsResult }
    | { ok: false; error: Error };
  warehouseNames?: Record<string, string | null>;
  snapshot?: (input: { lines: readonly { lineRef: string }[] }) => readonly {
    lineRef: string;
    poolState: "eligible" | "exhausted" | "absent" | "review";
    candidates: readonly { itemId: string; warehouseId: string; remaining: number }[];
    reason?: string;
  }[];
  snapshotError?: Error;
  preview?: (request: ReturnStockRequest) => Promise<unknown>;
}

const outcome = (
  lineRef: string,
  over: Partial<RestockReturnedItemsResult["outcomes"][number]> = {},
): RestockReturnedItemsResult["outcomes"][number] => ({
  lineRef,
  productId: P1,
  variantId: V1,
  requested: 2,
  applied: 2,
  shortfall: 0,
  outcome: "restocked",
  itemId: ITEM_1,
  warehouseId: W1,
  ...over,
});

const resultOf = (
  outcomes: RestockReturnedItemsResult["outcomes"],
): { ok: true; value: RestockReturnedItemsResult } => ({
  ok: true,
  value: { returnRequestId: RETURN, orderRef: ORDER, outcomes, rows: [] },
});

function build(scenario: Scenario = {}) {
  const calls: string[] = [];
  const lockOrder = vi.fn(async (_tx: unknown, _tenant: string, _order: string) => {
    calls.push("lock");
    return scenario.lock ?? { exists: true, open: true };
  });
  const findOrder = vi.fn(async (_ref: string, _tenant: string, _tx: unknown) => {
    calls.push("order");
    return scenario.orderMissing === true
      ? null
      : {
          items: [
            { id: { toString: () => LINE_A }, snapshot: { productId: P1, variantRef: V1 } },
            { id: { toString: () => LINE_B }, snapshot: { productId: P1, variantRef: V1 } },
            { id: { toString: () => LINE_C }, snapshot: { productId: P2, variantRef: undefined } },
          ],
        };
  });
  const pendingFor = vi.fn(async (_input: unknown, _tx: unknown) => {
    calls.push("pending");
    return { pending: scenario.pending ?? [], byLine: new Map() };
  });
  const executeIn = vi.fn(
    async (input: { lines: readonly { lineRef: string }[] }, _tx: unknown) => {
      calls.push("executeIn");
      if (scenario.restock !== undefined) return scenario.restock(input);
      return resultOf(input.lines.map((line) => outcome(line.lineRef)));
    },
  );
  // the planner's own read-only pool snapshot (what the pre-write location guard inspects)
  const snapshotIn = vi.fn(
    async (input: { lines: readonly { lineRef: string }[] }, _tx: unknown) => {
      calls.push("snapshot");
      if (scenario.snapshotError !== undefined)
        return { ok: false as const, error: scenario.snapshotError };
      return {
        ok: true as const,
        value: {
          firstShipmentAt: null,
          lines:
            scenario.snapshot?.(input) ??
            input.lines.map((line) => ({
              lineRef: line.lineRef,
              poolState: "eligible" as const,
              candidates: [{ itemId: ITEM_1, warehouseId: W1, remaining: 5 }],
            })),
        },
      };
    },
  );
  // the bulk name reader: every asked id is answered, null when the registry has no name
  const namesOf = vi.fn(async (_tenant: string, ids: readonly string[], _tx: unknown) => {
    calls.push(`names:${ids.join(",")}`);
    return new Map<string, string | null>(
      ids.map((warehouseId) => [warehouseId, scenario.warehouseNames?.[warehouseId] ?? null]),
    );
  });
  const preview = vi.fn(async (req: ReturnStockRequest, _tx: unknown) => {
    calls.push("preview");
    if (scenario.preview !== undefined) return scenario.preview(req);
    return { lines: [] };
  });
  const coordinator = new ReturnRestockCoordinator({
    lockOrder,
    restock: { executeIn, snapshotIn } as never,
    preview: { preview } as never,
    orders: { findById: findOrder } as never,
    settlement: { pendingFor } as never,
    warehouseNames: { namesOf } as never,
  });
  return {
    coordinator,
    calls,
    lockOrder,
    findOrder,
    pendingFor,
    executeIn,
    snapshotIn,
    namesOf,
    preview,
  };
}

describe("ReturnRestockCoordinator.apply — one locked tenant transaction", () => {
  it("takes the order lock FIRST (canonical order, request tenant, the caller's tx), then reads the order, the settlement, and only then restocks", async () => {
    const { coordinator, calls, lockOrder } = build();
    await coordinator.apply(request([lineA]), TX);
    expect(lockOrder).toHaveBeenCalledWith(TX, TENANT, ORDER);
    expect(calls).toEqual(["lock", "order", "pending", "snapshot", "executeIn"]);
  });

  it("does NOT gate on the order being open (a delivered/closed order is the normal returnable state)", async () => {
    const { coordinator, executeIn } = build({ lock: { exists: true, open: false } });
    const result = await coordinator.apply(request([lineA]), TX);
    expect(result.ok).toBe(true);
    expect(executeIn).toHaveBeenCalledTimes(1);
  });

  it("an order the lock cannot find refuses RESTOCK_UNAVAILABLE and reads and writes nothing more", async () => {
    const { coordinator, calls } = build({ lock: { exists: false, open: false } });
    expect(await coordinator.apply(request([lineA]), TX)).toEqual({
      ok: false,
      refusal: { code: "RESTOCK_UNAVAILABLE" },
    });
    expect(calls).toEqual(["lock"]);
  });

  it("an order that cannot be read after the lock refuses RESTOCK_UNAVAILABLE and writes nothing", async () => {
    const { coordinator, calls } = build({ orderMissing: true });
    expect(await coordinator.apply(request([lineA]), TX)).toEqual({
      ok: false,
      refusal: { code: "RESTOCK_UNAVAILABLE" },
    });
    expect(calls).toEqual(["lock", "order"]);
  });

  it("hands the restock ONLY the restock lines, in the persisted line order, with the explicit choice, every alias and every order line identity", async () => {
    const upper = ORDER.toUpperCase();
    const chosen: Line = { ...lineB, itemId: ITEM_2 };
    const { coordinator, executeIn } = build();
    await coordinator.apply(
      request([lineC, chosen, lineA], { orderRefAliases: [ORDER, upper] }),
      TX,
    );
    expect(executeIn).toHaveBeenCalledWith(
      {
        tenantId: TENANT,
        orderRef: ORDER,
        orderRefAliases: [ORDER, upper],
        returnRequestId: RETURN,
        actorId: "staff-1",
        lines: [
          { lineRef: LINE_B, productId: P1, variantId: V1, quantity: 1, itemId: ITEM_2 },
          { lineRef: LINE_A, productId: P1, variantId: V1, quantity: 2, itemId: null },
        ],
        orderLineIdentities: [
          { productId: P1, variantId: V1 },
          { productId: P2, variantId: null },
        ],
      },
      TX,
    );
  });

  it("asks the settlement about the restock lines only, with the order's lines and the aliases", async () => {
    const upper = ORDER.toUpperCase();
    const { coordinator, pendingFor } = build();
    await coordinator.apply(request([lineA, lineC], { orderRefAliases: [ORDER, upper] }), TX);
    expect(pendingFor).toHaveBeenCalledWith(
      {
        tenantId: TENANT,
        orderRefAliases: [ORDER, upper],
        orderLines: [
          { orderItemRef: LINE_A, productRef: P1, variantRef: V1 },
          { orderItemRef: LINE_B, productRef: P1, variantRef: V1 },
          { orderItemRef: LINE_C, productRef: P2, variantRef: null },
        ],
        lines: [{ orderItemRef: LINE_A, productRef: P1, variantRef: V1 }],
      },
      TX,
    );
  });

  it("an unsettled dispatch refuses SHIPMENT_STOCK_PENDING with the fulfilment ids BEFORE any allocation: the restock is never called", async () => {
    const { coordinator, executeIn, calls } = build({
      pending: [
        { id: id(0x501), dispatchedAt: new Date("2026-12-01T10:00:00Z") },
        { id: id(0x502), dispatchedAt: new Date("2026-12-01T11:00:00Z") },
      ],
    });
    expect(await coordinator.apply(request([lineA]), TX)).toEqual({
      ok: false,
      refusal: { code: "SHIPMENT_STOCK_PENDING", fulfilmentIds: [id(0x501), id(0x502)] },
    });
    expect(executeIn).not.toHaveBeenCalled();
    expect(calls).toEqual(["lock", "order", "pending"]);
  });

  it("answers one outcome per request line in request order: restock lines mapped, other lines no_stock_effect with their own disposition", async () => {
    const { coordinator } = build({
      restock: (input) =>
        resultOf([
          outcome(input.lines[0]?.lineRef ?? "", {
            requested: 1,
            applied: 0,
            shortfall: 1,
            outcome: "capped",
          }),
          outcome(input.lines[1]?.lineRef ?? "", {
            requested: 2,
            applied: 2,
            itemId: ITEM_2,
            warehouseId: W2,
          }),
        ]),
    });
    const lines = [lineB, lineC, lineA];
    const result = await coordinator.apply(request(lines), TX);
    expect(result).toEqual({
      ok: true,
      lines: [
        {
          orderItemRef: LINE_B,
          disposition: "restock",
          requestedQuantity: 1,
          appliedQuantity: 0,
          outcome: "capped",
          itemId: ITEM_1,
          warehouseId: W1,
        },
        {
          orderItemRef: LINE_C,
          disposition: "discard",
          requestedQuantity: 3,
          appliedQuantity: 0,
          outcome: "no_stock_effect",
          itemId: null,
          warehouseId: null,
        },
        {
          orderItemRef: LINE_A,
          disposition: "restock",
          requestedQuantity: 2,
          appliedQuantity: 2,
          outcome: "restocked",
          itemId: ITEM_2,
          warehouseId: W2,
        },
      ],
    });
    // the answer satisfies the SAME predicate the returns side applies before it persists anything
    expect(result.ok && isCoherentStockOutcomes(request(lines).lines, result.lines)).toBe(true);
  });

  it("absence and exhaustion keep their identities: no_recorded_deduction is null/null, an exhausted chosen row is a capped zero echoing the choice", async () => {
    const chosen: Line = { ...lineA, itemId: ITEM_2 };
    const { coordinator } = build({
      restock: (input) =>
        resultOf([
          outcome(input.lines[0]?.lineRef ?? "", {
            applied: 0,
            shortfall: 2,
            outcome: "capped",
            itemId: ITEM_2,
            warehouseId: W2,
          }),
          outcome(input.lines[1]?.lineRef ?? "", {
            requested: 1,
            applied: 0,
            shortfall: 1,
            outcome: "no_recorded_deduction",
            itemId: null,
            warehouseId: null,
          }),
        ]),
    });
    const lines = [chosen, lineB];
    const result = await coordinator.apply(request(lines), TX);
    expect(result.ok && isCoherentStockOutcomes(lines, result.lines)).toBe(true);
  });

  it("a decision with NO restock line never reaches the restock or the settlement: every line is no_stock_effect", async () => {
    const { coordinator, calls } = build();
    const lines: Line[] = [lineC, { ...lineA, disposition: "refurbish" }];
    const result = await coordinator.apply(request(lines), TX);
    expect(calls).toEqual(["lock"]);
    expect(result.ok && result.lines.map((l) => [l.outcome, l.appliedQuantity, l.itemId])).toEqual([
      ["no_stock_effect", 0, null],
      ["no_stock_effect", 0, null],
    ]);
    expect(result.ok && isCoherentStockOutcomes(lines, result.lines)).toBe(true);
  });

  it("RESTOCK_LOCATION_REQUIRED carries every candidate with its tenant warehouse name (null when unknown) from ONE bulk lookup of the distinct warehouses", async () => {
    const { coordinator, namesOf } = build({
      warehouseNames: { [W1]: "Cairo", [W2]: null },
      restock: () => ({
        ok: false,
        error: new RestockRefusalError("RESTOCK_LOCATION_REQUIRED", [
          {
            lineRef: LINE_A,
            candidates: [
              { itemId: ITEM_1, warehouseId: W1, remaining: 3 },
              { itemId: ITEM_2, warehouseId: W2, remaining: 1 },
            ],
          },
          { lineRef: LINE_B, candidates: [{ itemId: ITEM_1, warehouseId: W1, remaining: 3 }] },
        ]),
      }),
    });
    expect(await coordinator.apply(request([lineA, lineB]), TX)).toEqual({
      ok: false,
      refusal: {
        code: "RESTOCK_LOCATION_REQUIRED",
        lines: [
          {
            orderItemRef: LINE_A,
            candidates: [
              { itemId: ITEM_1, warehouseId: W1, warehouseName: "Cairo", remaining: 3 },
              { itemId: ITEM_2, warehouseId: W2, warehouseName: null, remaining: 1 },
            ],
          },
          {
            orderItemRef: LINE_B,
            candidates: [{ itemId: ITEM_1, warehouseId: W1, warehouseName: "Cairo", remaining: 3 }],
          },
        ],
      },
    });
    expect(namesOf).toHaveBeenCalledTimes(1);
    expect(namesOf).toHaveBeenCalledWith(TENANT, [W1, W2], TX);
  });

  it("a stale or foreign choice (an EMPTY refreshed candidate list) is still a location refusal, never rerouted, and looks no warehouse up", async () => {
    const { coordinator, namesOf } = build({
      restock: () => ({
        ok: false,
        error: new RestockRefusalError("RESTOCK_LOCATION_REQUIRED", [
          { lineRef: LINE_A, candidates: [] },
        ]),
      }),
    });
    expect(await coordinator.apply(request([{ ...lineA, itemId: id(0x2ff) }]), TX)).toEqual({
      ok: false,
      refusal: {
        code: "RESTOCK_LOCATION_REQUIRED",
        lines: [{ orderItemRef: LINE_A, candidates: [] }],
      },
    });
    expect(namesOf).not.toHaveBeenCalled();
  });

  it("RESTOCK_REVIEW_REQUIRED carries the planner's reason per line; a location-only line beside it is not a review line", async () => {
    const { coordinator } = build({
      restock: () => ({
        ok: false,
        error: new RestockRefusalError("RESTOCK_REVIEW_REQUIRED", [
          { lineRef: LINE_A, reason: "mixed_variant_identity" },
          { lineRef: LINE_B, candidates: [{ itemId: ITEM_1, warehouseId: W1, remaining: 1 }] },
        ]),
      }),
    });
    expect(await coordinator.apply(request([lineA, lineB]), TX)).toEqual({
      ok: false,
      refusal: {
        code: "RESTOCK_REVIEW_REQUIRED",
        lines: [{ orderItemRef: LINE_A, reason: "mixed_variant_identity" }],
      },
    });
  });

  it("an input validation error from the restock is an unexpected programming error: it THROWS (rolls back), never a returned refusal", async () => {
    const failure = new ValidationError("Invalid returns restock", []);
    const { coordinator } = build({ restock: () => ({ ok: false, error: failure }) });
    await expect(coordinator.apply(request([lineA]), TX)).rejects.toBe(failure);
  });

  it("a lost claim or any late failure PROPAGATES untouched: never converted into already_restocked or a refusal", async () => {
    const lost = new Error("order_return claim lost for (return r, item i)");
    const { coordinator } = build({
      restock: () => {
        throw lost;
      },
    });
    await expect(coordinator.apply(request([lineA]), TX)).rejects.toBe(lost);
  });

  describe("an implicated location Returns cannot represent (a legacy, non-UUID warehouse id) is a typed review BEFORE any claim, save or registry query", () => {
    const legacy = (lineRef: string) => ({
      lineRef,
      poolState: "eligible" as const,
      candidates: [{ itemId: ITEM_1, warehouseId: "wh-legacy-1", remaining: 5 }],
    });

    it("a SOLE non-UUID candidate refuses RETURN_REVIEW_REQUIRED (reason unrepresentable_location) and nothing past the read happens", async () => {
      const { coordinator, executeIn, namesOf, calls } = build({
        snapshot: (input) => input.lines.map((line) => legacy(line.lineRef)),
      });
      const refused = await coordinator.apply(request([lineA]), TX).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(ReturnStockRefusedError);
      const refusal = (refused as ReturnStockRefusedError).refusal;
      expect(refusal.refusalCode).toBe("RETURN_REVIEW_REQUIRED");
      expect(refusal.details).toEqual({
        orderRef: ORDER,
        reasons: [
          {
            code: "UNREPRESENTABLE_LOCATION",
            reason: "unrepresentable_location",
            orderItemRef: LINE_A,
          },
        ],
      });
      expect(executeIn).not.toHaveBeenCalled();
      expect(namesOf).not.toHaveBeenCalled();
      expect(calls).toEqual(["lock", "order", "pending", "snapshot"]);
    });

    it("the UUID guard is what protects T3a: the answer the sole non-UUID candidate WOULD have produced fails the real isCoherentStockOutcomes", () => {
      const lines = request([lineA]).lines;
      const wouldBe = [
        {
          orderItemRef: LINE_A,
          disposition: "restock" as const,
          requestedQuantity: 2,
          appliedQuantity: 2,
          outcome: "restocked" as const,
          itemId: ITEM_1,
          warehouseId: "wh-legacy-1",
        },
      ];
      expect(isCoherentStockOutcomes(lines, wouldBe)).toBe(false);
      expect(isCoherentStockOutcomes(lines, [{ ...wouldBe[0]!, warehouseId: W1 }])).toBe(true);
    });

    it("one non-UUID candidate among several (even beside an explicit UUID choice) still refuses: the row is never dropped and the rest rerouted", async () => {
      const { coordinator, executeIn } = build({
        snapshot: (input) =>
          input.lines.map((line) => ({
            lineRef: line.lineRef,
            poolState: "eligible" as const,
            candidates: [
              { itemId: ITEM_1, warehouseId: W1, remaining: 2 },
              { itemId: ITEM_2, warehouseId: "wh-legacy-1", remaining: 2 },
            ],
          })),
      });
      await expect(
        coordinator.apply(request([{ ...lineA, itemId: ITEM_1 }]), TX),
      ).rejects.toBeInstanceOf(ReturnStockRefusedError);
      expect(executeIn).not.toHaveBeenCalled();
    });

    it("every implicated restock line is named, in request order; lines with no candidate (exhausted/absent/review) and non-restock lines are not implicated", async () => {
      const { coordinator, executeIn } = build({
        snapshot: (input) =>
          input.lines.map((line) =>
            line.lineRef === LINE_A
              ? legacy(line.lineRef)
              : { lineRef: line.lineRef, poolState: "exhausted" as const, candidates: [] },
          ),
      });
      const refused = await coordinator
        .apply(request([lineA, lineB, lineC]), TX)
        .catch((error: unknown) => error);
      expect((refused as ReturnStockRefusedError).refusal.details).toMatchObject({
        reasons: [{ orderItemRef: LINE_A }],
      });
      expect(executeIn).not.toHaveBeenCalled();

      const fine = build({
        snapshot: (input) =>
          input.lines.map((line) => ({
            lineRef: line.lineRef,
            poolState: "exhausted" as const,
            candidates: [],
          })),
      });
      expect((await fine.coordinator.apply(request([lineA, lineB]), TX)).ok).toBe(true);
      expect(fine.executeIn).toHaveBeenCalledTimes(1);
    });

    it("a case-different UUID is representable; a blank or malformed id is not", async () => {
      const upper = build({
        snapshot: (input) =>
          input.lines.map((line) => ({
            lineRef: line.lineRef,
            poolState: "eligible" as const,
            candidates: [{ itemId: ITEM_1, warehouseId: W1.toUpperCase(), remaining: 2 }],
          })),
      });
      await upper.coordinator.apply(request([lineA]), TX);
      expect(upper.executeIn).toHaveBeenCalledTimes(1);
      for (const bad of ["", " ", "00000000-0000-4000-8000-00000000010", "wh-1"]) {
        const refused = build({
          snapshot: (input) =>
            input.lines.map((line) => ({
              lineRef: line.lineRef,
              poolState: "eligible" as const,
              candidates: [{ itemId: ITEM_1, warehouseId: bad, remaining: 2 }],
            })),
        });
        await expect(refused.coordinator.apply(request([lineA]), TX)).rejects.toBeInstanceOf(
          ReturnStockRefusedError,
        );
        expect(refused.executeIn).not.toHaveBeenCalled();
      }
    });

    it("a failed pool snapshot propagates untouched and nothing is restocked", async () => {
      const failure = new ValidationError("Invalid returns restock", []);
      const { coordinator, executeIn } = build({ snapshotError: failure });
      await expect(coordinator.apply(request([lineA]), TX)).rejects.toBe(failure);
      expect(executeIn).not.toHaveBeenCalled();
    });

    it("the snapshot asks the same plan input as the restock minus the choice: restock lines only, persisted order, every alias, every identity", async () => {
      const { coordinator, snapshotIn } = build();
      await coordinator.apply(request([lineC, { ...lineB, itemId: ITEM_2 }, lineA]), TX);
      expect(snapshotIn).toHaveBeenCalledWith(
        {
          tenantId: TENANT,
          orderRef: ORDER,
          orderRefAliases: [ORDER],
          returnRequestId: RETURN,
          actorId: "staff-1",
          lines: [
            { lineRef: LINE_B, productId: P1, variantId: V1, quantity: 1, itemId: null },
            { lineRef: LINE_A, productId: P1, variantId: V1, quantity: 2, itemId: null },
          ],
          orderLineIdentities: [
            { productId: P1, variantId: V1 },
            { productId: P2, variantId: null },
          ],
        },
        TX,
      );
    });
  });

  it("a failed settlement read propagates (an unreadable settlement is never read as 'nothing pending')", async () => {
    const failing = build();
    failing.pendingFor.mockRejectedValueOnce(new Error("settlement down"));
    await expect(failing.coordinator.apply(request([lineA]), TX)).rejects.toThrow(
      "settlement down",
    );
    expect(failing.executeIn).not.toHaveBeenCalled();
  });

  it("holds no tenant at construction time (the multi-tenant boot guard walks the composed graph)", () => {
    const { coordinator } = build();
    const own = Object.values(coordinator as unknown as Record<string, unknown>);
    expect(own.some((value) => typeof value === "string")).toBe(false);
  });
});

describe("ReturnRestockCoordinator.preview", () => {
  it("locks the order first, then delegates to the preview producer with the same request and tx, answering exactly its result", async () => {
    const produced = { lines: [{ orderItemRef: LINE_A }] };
    const { coordinator, calls, preview, lockOrder } = build({ preview: async () => produced });
    const req = request([lineA]);
    expect(await coordinator.preview(req, TX)).toBe(produced);
    expect(lockOrder).toHaveBeenCalledWith(TX, TENANT, ORDER);
    expect(preview).toHaveBeenCalledWith(req, TX);
    expect(calls).toEqual(["lock", "preview"]);
  });

  it("an order the lock cannot find REJECTS (a preview is unavailable, never an empty eligible set)", async () => {
    const { coordinator, preview } = build({ lock: { exists: false, open: false } });
    await expect(coordinator.preview(request([lineA]), TX)).rejects.toThrow();
    expect(preview).not.toHaveBeenCalled();
  });

  it("a failing producer rejects (the list reads it as unavailable)", async () => {
    const { coordinator } = build({
      preview: async () => {
        throw new Error("snapshot down");
      },
    });
    await expect(coordinator.preview(request([lineA]), TX)).rejects.toThrow("snapshot down");
  });
});
