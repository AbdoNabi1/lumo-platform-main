import { beforeEach, describe, expect, it, vi } from "vitest";
import { isValidAcceptPreview, type ReturnStockRequest } from "@platform/returns";
import { ValidationError } from "@platform/utils";
import type { RestockPoolSnapshotLine } from "@platform/inventory";
import { ManualOverlapUnavailableError } from "./return-manual-overlap";
import { ReturnAcceptPreviewProducer } from "./return-accept-preview";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const TX = { tx: true };
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const ORDER = id(0xf1);
const RETURN = id(0x601);
const P1 = id(0x01);
const V1 = id(0x11);
const P2 = id(0x02);
const LINE_A = id(0xa1);
const LINE_B = id(0xa2);
const LINE_C = id(0xa3);
const ITEM_1 = id(0x201);
const ITEM_2 = id(0x202);
const W1 = id(0x101);
const W2 = id(0x102);
const SINCE = new Date("2026-12-01T10:00:00.000Z");

const lines = [
  { orderItemRef: LINE_A, productRef: P1, variantRef: V1, quantity: 2 },
  { orderItemRef: LINE_B, productRef: P1, variantRef: V1, quantity: 1 },
];

const request = (over: Partial<ReturnStockRequest> = {}): ReturnStockRequest => ({
  tenantId: TENANT,
  returnId: RETURN,
  orderRef: ORDER,
  orderRefAliases: [ORDER],
  actorId: "staff-1",
  lines: lines.map((line) => ({ ...line, disposition: "restock" as const, itemId: null })),
  orderLineIdentities: [{ productId: P1, variantId: V1 }],
  ...over,
});

const eligible = (lineRef: string, candidates: RestockPoolSnapshotLine["candidates"]) =>
  ({ lineRef, poolState: "eligible", candidates }) as RestockPoolSnapshotLine;

interface Scenario {
  snapshot?: readonly RestockPoolSnapshotLine[];
  firstShipmentAt?: Date | null;
  pendingByLine?: Record<string, string[]>;
  warehouses?: Record<string, string | null | "missing">;
  manual?: (product: string, variant: string) => Promise<number>;
  snapshotError?: Error;
  order?: "missing";
}

function build(scenario: Scenario = {}) {
  const calls: string[] = [];
  const snapshotIn = vi.fn(async (_input: unknown, _tx: unknown) => {
    calls.push("snapshot");
    if (scenario.snapshotError !== undefined)
      return { ok: false as const, error: scenario.snapshotError };
    return {
      ok: true as const,
      value: {
        lines: scenario.snapshot ?? [
          eligible(LINE_A, [{ itemId: ITEM_1, warehouseId: W1, remaining: 3 }]),
          eligible(LINE_B, [{ itemId: ITEM_1, warehouseId: W1, remaining: 3 }]),
        ],
        firstShipmentAt: scenario.firstShipmentAt === undefined ? SINCE : scenario.firstShipmentAt,
      },
    };
  });
  const findOrder = vi.fn(async () => {
    calls.push("order");
    return scenario.order === "missing"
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
    const byLine = new Map(
      Object.entries(scenario.pendingByLine ?? {}).map(([ref, ids]) => [
        ref,
        ids.map((pendingId) => ({ id: pendingId, dispatchedAt: SINCE })),
      ]),
    );
    const union = new Map<string, { id: string; dispatchedAt: Date }>();
    for (const list of byLine.values()) for (const p of list) union.set(p.id, p);
    return { pending: [...union.values()], byLine };
  });
  // the bulk name reader: every asked id is answered, null for a registry miss (the reader's own contract)
  const namesOf = vi.fn(async (_tenant: string, ids: readonly string[], _tx: unknown) => {
    calls.push(`names:${ids.join(",")}`);
    return new Map<string, string | null>(
      ids.map((warehouseId) => {
        const name = scenario.warehouses?.[warehouseId];
        return [
          warehouseId,
          name === "missing" ? null : name === undefined ? `name-${warehouseId.slice(-3)}` : name,
        ];
      }),
    );
  });
  const readManual = vi.fn(async (_t: string, product: string, variant: string) => {
    calls.push(`manual:${product}:${variant}`);
    return scenario.manual === undefined ? 0 : scenario.manual(product, variant);
  });
  const producer = new ReturnAcceptPreviewProducer({
    restock: { snapshotIn } as never,
    settlement: { pendingFor } as never,
    orders: { findById: findOrder } as never,
    warehouseNames: { namesOf } as never,
    readManualOverlap: readManual,
  });
  return { producer, calls, snapshotIn, pendingFor, namesOf, findOrder, readManual };
}

describe("ReturnAcceptPreviewProducer.preview — what staff sees before an irreversible restock acceptance", () => {
  it("every preview satisfies isValidAcceptPreview exactly: one entry per line in order, eligible with candidates, a known manual advisory", async () => {
    const { producer } = build({ manual: async () => 4 });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines).toEqual([
      {
        orderItemRef: LINE_A,
        requestedQuantity: 2,
        candidates: [
          { itemId: ITEM_1, warehouseId: W1, warehouseName: `name-${W1.slice(-3)}`, remaining: 3 },
        ],
        poolState: "eligible",
        shipmentPending: false,
        manualReturnRestock: {
          state: "known",
          quantity: 4,
          scope: "variant_since_first_shipment",
        },
      },
      {
        orderItemRef: LINE_B,
        requestedQuantity: 1,
        candidates: [
          { itemId: ITEM_1, warehouseId: W1, warehouseName: `name-${W1.slice(-3)}`, remaining: 3 },
        ],
        poolState: "eligible",
        shipmentPending: false,
        manualReturnRestock: {
          state: "known",
          quantity: 4,
          scope: "variant_since_first_shipment",
        },
      },
    ]);
  });

  it("asks the snapshot with the request's tenant, canonical order, ALL aliases, return id, actor and every order line identity", async () => {
    const upper = ORDER.toUpperCase();
    const { producer, snapshotIn } = build();
    await producer.preview(request({ orderRefAliases: [ORDER, upper] }), TX);
    expect(snapshotIn).toHaveBeenCalledWith(
      {
        tenantId: TENANT,
        orderRef: ORDER,
        orderRefAliases: [ORDER, upper],
        returnRequestId: RETURN,
        actorId: "staff-1",
        lines: [
          { lineRef: LINE_A, productId: P1, variantId: V1, quantity: 2, itemId: null },
          { lineRef: LINE_B, productId: P1, variantId: V1, quantity: 1, itemId: null },
        ],
        orderLineIdentities: [{ productId: P1, variantId: V1 }],
      },
      TX,
    );
  });

  it("two warehouses: BOTH candidates are published with their tenant warehouse names from ONE bulk lookup of the distinct ids", async () => {
    const { producer, namesOf } = build({
      snapshot: [
        eligible(LINE_A, [
          { itemId: ITEM_1, warehouseId: W1, remaining: 2 },
          { itemId: ITEM_2, warehouseId: W2, remaining: 5 },
        ]),
        eligible(LINE_B, [
          { itemId: ITEM_1, warehouseId: W1, remaining: 2 },
          { itemId: ITEM_2, warehouseId: W2, remaining: 5 },
        ]),
      ],
      warehouses: { [W1]: "Cairo", [W2]: "Alexandria" },
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines[0]?.candidates).toEqual([
      { itemId: ITEM_1, warehouseId: W1, warehouseName: "Cairo", remaining: 2 },
      { itemId: ITEM_2, warehouseId: W2, warehouseName: "Alexandria", remaining: 5 },
    ]);
    expect(namesOf).toHaveBeenCalledTimes(1);
    expect(namesOf).toHaveBeenCalledWith(TENANT, [W1, W2], TX);
  });

  it("no bulk lookup at all when no candidate is published (exhausted, absent, review, pending lines)", async () => {
    const { producer, namesOf } = build({
      snapshot: [
        { lineRef: LINE_A, poolState: "exhausted", candidates: [] },
        { lineRef: LINE_B, poolState: "absent", candidates: [] },
      ],
    });
    await producer.preview(request(), TX);
    const pending = build({ pendingByLine: { [LINE_A]: [id(0x501)], [LINE_B]: [id(0x501)] } });
    await pending.producer.preview(request(), TX);
    expect(namesOf).not.toHaveBeenCalled();
    expect(pending.namesOf).not.toHaveBeenCalled();
  });

  it("a warehouse the tenant has no registry row for, or with a blank name, falls back to null — never an invented label", async () => {
    const { producer } = build({
      snapshot: [
        eligible(LINE_A, [
          { itemId: ITEM_1, warehouseId: W1, remaining: 2 },
          { itemId: ITEM_2, warehouseId: W2, remaining: 5 },
        ]),
        eligible(LINE_B, [{ itemId: ITEM_1, warehouseId: W1, remaining: 2 }]),
      ],
      warehouses: { [W1]: "missing", [W2]: "   " },
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines.flatMap((l) => l.candidates.map((c) => c.warehouseName))).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("exhausted, absent and review pools publish NO candidates and the matching state", async () => {
    const { producer } = build({
      snapshot: [
        { lineRef: LINE_A, poolState: "exhausted", candidates: [] },
        { lineRef: LINE_B, poolState: "review", candidates: [], reason: "mixed_variant_identity" },
      ],
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines.map((l) => [l.poolState, l.candidates.length, l.shipmentPending])).toEqual(
      [
        ["exhausted", 0, false],
        ["review", 0, false],
      ],
    );
    const absent = await build({
      snapshot: [
        { lineRef: LINE_A, poolState: "absent", candidates: [] },
        { lineRef: LINE_B, poolState: "absent", candidates: [] },
      ],
    }).producer.preview(request(), TX);
    expect(absent.lines.map((l) => l.poolState)).toEqual(["absent", "absent"]);
  });

  it("a line whose pool names a location Returns cannot represent (non-UUID warehouse id) is explicitly REVIEW with no candidates: never a fabricated id, never dropped and rerouted, never sent to the registry", async () => {
    const { producer, namesOf } = build({
      snapshot: [
        eligible(LINE_A, [
          { itemId: ITEM_1, warehouseId: W1, remaining: 2 },
          { itemId: ITEM_2, warehouseId: "wh-legacy-1", remaining: 5 },
        ]),
        eligible(LINE_B, [{ itemId: ITEM_1, warehouseId: W1, remaining: 2 }]),
      ],
    });
    const preview = await producer.preview(request(), TX);
    // the REAL T3a validator accepts it (it would reject a non-UUID candidate or an eligible pool with none)
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines[0]).toMatchObject({
      orderItemRef: LINE_A,
      poolState: "review",
      shipmentPending: false,
      candidates: [],
    });
    // the neighbouring representable line is untouched, and only its UUID warehouse was looked up
    expect(preview.lines[1]).toMatchObject({
      poolState: "eligible",
      candidates: [{ warehouseId: W1 }],
    });
    expect(namesOf).toHaveBeenCalledTimes(1);
    expect(namesOf).toHaveBeenCalledWith(TENANT, [W1], TX);
    expect(JSON.stringify(preview)).not.toContain("wh-legacy-1");
  });

  it("the preview a non-UUID candidate WOULD have produced is rejected by the real validator (why the guard exists); when it is the only pool nothing is looked up", async () => {
    const unguarded = {
      lines: [
        {
          orderItemRef: LINE_A,
          requestedQuantity: 2,
          candidates: [
            { itemId: ITEM_1, warehouseId: "wh-legacy-1", warehouseName: null, remaining: 3 },
          ],
          poolState: "eligible",
          shipmentPending: false,
          manualReturnRestock: { state: "unavailable" },
        },
      ],
    };
    expect(isValidAcceptPreview(unguarded, request().lines.slice(0, 1))).toBe(false);

    const { producer, namesOf } = build({
      snapshot: [
        eligible(LINE_A, [{ itemId: ITEM_1, warehouseId: "wh-legacy-1", remaining: 3 }]),
        { lineRef: LINE_B, poolState: "absent", candidates: [] },
      ],
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines.map((l) => l.poolState)).toEqual(["review", "absent"]);
    expect(namesOf).not.toHaveBeenCalled();
  });

  it("a pending line stays pending even when its pool also names an unrepresentable location (settle first)", async () => {
    const { producer } = build({
      snapshot: [
        eligible(LINE_A, [{ itemId: ITEM_1, warehouseId: "wh-legacy-1", remaining: 3 }]),
        eligible(LINE_B, [{ itemId: ITEM_1, warehouseId: W1, remaining: 3 }]),
      ],
      pendingByLine: { [LINE_A]: [id(0x501)] },
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines[0]).toMatchObject({ poolState: "pending", shipmentPending: true });
  });

  it("an unsettled dispatch that could feed a line makes THAT line pending with the flag, no candidates; the other line is untouched", async () => {
    const { producer } = build({ pendingByLine: { [LINE_A]: [id(0x501)] } });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines[0]).toMatchObject({
      poolState: "pending",
      shipmentPending: true,
      candidates: [],
    });
    expect(preview.lines[1]).toMatchObject({ poolState: "eligible", shipmentPending: false });
  });

  it("pending wins over a review/exhausted/absent pool (settle first; the verdict is not final)", async () => {
    const { producer } = build({
      snapshot: [
        { lineRef: LINE_A, poolState: "absent", candidates: [] },
        { lineRef: LINE_B, poolState: "review", candidates: [], reason: "variant_unproven" },
      ],
      pendingByLine: { [LINE_A]: [id(0x501)], [LINE_B]: [id(0x501)] },
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines.map((l) => l.poolState)).toEqual(["pending", "pending"]);
  });

  it("asks the settlement with the aliases, every order line (canonical refs, product, variant or null) and the asked lines", async () => {
    const upper = ORDER.toUpperCase();
    const { producer, pendingFor } = build();
    await producer.preview(request({ orderRefAliases: [ORDER, upper] }), TX);
    expect(pendingFor).toHaveBeenCalledWith(
      {
        tenantId: TENANT,
        orderRefAliases: [ORDER, upper],
        orderLines: [
          { orderItemRef: LINE_A, productRef: P1, variantRef: V1 },
          { orderItemRef: LINE_B, productRef: P1, variantRef: V1 },
          { orderItemRef: LINE_C, productRef: P2, variantRef: null },
        ],
        lines: [
          { orderItemRef: LINE_A, productRef: P1, variantRef: V1 },
          { orderItemRef: LINE_B, productRef: P1, variantRef: V1 },
        ],
      },
      TX,
    );
  });

  it("manual advisory: unavailable without an anchor (no recorded shipment) or without a proven variant; known zero otherwise; one read per product and variant", async () => {
    const noAnchor = await build({ firstShipmentAt: null }).producer.preview(request(), TX);
    expect(isValidAcceptPreview(noAnchor, request().lines)).toBe(true);
    expect(noAnchor.lines.map((l) => l.manualReturnRestock)).toEqual([
      { state: "unavailable" },
      { state: "unavailable" },
    ]);

    const noVariant = build();
    const unproven = await noVariant.producer.preview(
      request({
        lines: [{ ...request().lines[0]!, variantRef: null }, request().lines[1]!],
      }),
      TX,
    );
    expect(unproven.lines[0]?.manualReturnRestock).toEqual({ state: "unavailable" });
    expect(unproven.lines[1]?.manualReturnRestock).toEqual({
      state: "known",
      quantity: 0,
      scope: "variant_since_first_shipment",
    });

    const shared = build();
    await shared.producer.preview(request(), TX);
    expect(shared.readManual).toHaveBeenCalledTimes(1);
    expect(shared.readManual).toHaveBeenCalledWith(TENANT, P1, V1, SINCE, TX);
  });

  it("an unsafe manual-overlap RESULT is per-line unavailable; the preview itself survives", async () => {
    const { producer } = build({
      manual: async () => {
        throw new ManualOverlapUnavailableError("unsafe");
      },
    });
    const preview = await producer.preview(request(), TX);
    expect(isValidAcceptPreview(preview, request().lines)).toBe(true);
    expect(preview.lines.map((l) => l.manualReturnRestock)).toEqual([
      { state: "unavailable" },
      { state: "unavailable" },
    ]);
  });

  it("a FAILED required read rejects the whole preview (the list shows it unavailable; never an empty eligible set): manual query, snapshot, settlement, warehouse, order", async () => {
    await expect(
      build({
        manual: async () => {
          throw new Error("db down");
        },
      }).producer.preview(request(), TX),
    ).rejects.toThrow("db down");
    await expect(
      build({ snapshotError: new ValidationError("bad") }).producer.preview(request(), TX),
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(build({ order: "missing" }).producer.preview(request(), TX)).rejects.toThrow();
    const failing = build();
    failing.pendingFor.mockRejectedValueOnce(new Error("settlement down"));
    await expect(failing.producer.preview(request(), TX)).rejects.toThrow("settlement down");
    const noWarehouse = build();
    noWarehouse.namesOf.mockRejectedValueOnce(new Error("warehouse read down"));
    await expect(noWarehouse.producer.preview(request(), TX)).rejects.toThrow(
      "warehouse read down",
    );
  });

  it("reads in a fixed order: order lines, pool snapshot, settlement, warehouse names, then the advisory", async () => {
    const { producer, calls } = build();
    await producer.preview(request(), TX);
    expect(calls).toEqual(["order", "snapshot", "pending", `names:${W1}`, `manual:${P1}:${V1}`]);
  });

  it("never invents a known value for a snapshot that does not cover the lines: a short or reordered snapshot rejects", async () => {
    await expect(
      build({
        snapshot: [eligible(LINE_A, [{ itemId: ITEM_1, warehouseId: W1, remaining: 1 }])],
      }).producer.preview(request(), TX),
    ).rejects.toThrow();
    await expect(
      build({
        snapshot: [
          eligible(LINE_B, [{ itemId: ITEM_1, warehouseId: W1, remaining: 1 }]),
          eligible(LINE_A, [{ itemId: ITEM_1, warehouseId: W1, remaining: 1 }]),
        ],
      }).producer.preview(request(), TX),
    ).rejects.toThrow();
  });
});
