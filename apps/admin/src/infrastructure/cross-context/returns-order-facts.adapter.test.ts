import { describe, expect, it, vi } from "vitest";
import type { OrderLedgerReader } from "@platform/inventory";
import {
  CanonicalOnlyAliasReader,
  PrismaOrderRefAliasReader,
  ReturnOrderFactsAdapter,
  type OrderRefAliasReader,
} from "./returns-order-facts.adapter";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-0000000000f1";
const LINE_1 = "00000000-0000-4000-8000-0000000000A1";
const TX = { tx: true };

interface Scenario {
  readonly exists?: boolean;
  readonly open?: boolean;
  readonly history?: readonly string[];
  readonly missingOrder?: boolean;
  readonly fulfilments?: readonly {
    dispatchedAt?: Date;
    deliveredAt?: Date;
    status?: string;
  }[];
  readonly ledger?: readonly { kind: string }[];
  readonly aliases?: readonly string[];
  readonly ledgerError?: Error;
}

function build(scenario: Scenario = {}) {
  const calls: string[] = [];
  const lockOrder = vi.fn(async (_tx: unknown, _tenant: string, _order: string) => {
    calls.push("lock");
    return { exists: scenario.exists ?? true, open: scenario.open ?? true };
  });
  const order = {
    history: (scenario.history ?? ["created"]).map((type) => ({ type })),
    items: [
      {
        id: { toString: () => LINE_1 },
        snapshot: { productId: "product-1", variantRef: undefined },
        quantity: 5,
        netQuantity: 4,
        returnableQuantity: 3,
      },
      {
        id: { toString: () => "00000000-0000-4000-8000-0000000000a2" },
        snapshot: { productId: "product-2", variantRef: "v-2" },
        quantity: 1,
        netQuantity: 1,
        returnableQuantity: 1,
      },
      {
        id: { toString: () => "00000000-0000-4000-8000-0000000000a3" },
        snapshot: { productId: "product-3", variantRef: "v-3" },
        quantity: 2,
        netQuantity: 2,
        returnableQuantity: 0,
      },
    ],
  };
  const findById = vi.fn(async () => {
    calls.push("order");
    return scenario.missingOrder === true ? null : order;
  });
  const findAllByOrderRefs = vi.fn(async (refs: readonly string[]) => {
    calls.push("fulfilments");
    const map = new Map<string, unknown[]>();
    if (scenario.fulfilments !== undefined) {
      map.set(
        refs[0] ?? ORDER,
        scenario.fulfilments.map((f) => ({
          dispatchedAt: f.dispatchedAt,
          deliveredAt: f.deliveredAt,
          status: { value: f.status ?? "confirmed" },
        })),
      );
    }
    return map;
  });
  const findOrderLedger = vi.fn(async () => {
    calls.push("ledger");
    if (scenario.ledgerError !== undefined) throw scenario.ledgerError;
    return (scenario.ledger ?? []) as never;
  });
  const aliasesOf = vi.fn(async (_tenant: string, canonical: string) => {
    calls.push("aliases");
    return scenario.aliases ?? [canonical];
  });
  const adapter = new ReturnOrderFactsAdapter({
    lockOrder,
    orders: { findById } as never,
    fulfilments: { findAllByOrderRefs } as never,
    ledger: { findOrderLedger } as unknown as OrderLedgerReader,
    aliases: { aliasesOf } as OrderRefAliasReader,
  });
  return { adapter, calls, lockOrder, findById, findAllByOrderRefs, findOrderLedger, aliasesOf };
}

describe("ReturnOrderFactsAdapter.lockAndReadInTx", () => {
  it("normalizes the spelling BEFORE the lock: trimmed, lowercased, and the canonical id is what is locked and read", async () => {
    expect.hasAssertions();
    const { adapter, lockOrder, findById, calls } = build();
    const facts = await adapter.lockAndReadInTx(`  ${ORDER.toUpperCase()}\n`, TENANT, TX);
    expect(lockOrder).toHaveBeenCalledWith(TX, TENANT, ORDER);
    expect(findById).toHaveBeenCalledWith(ORDER, TENANT, TX);
    expect(facts?.canonicalRef).toBe(ORDER);
    expect(calls[0]).toBe("lock");
  });

  it("answers null WITHOUT locking or reading for a non-UUID, blank, malformed or free-text ref", async () => {
    expect.hasAssertions();
    const { adapter, lockOrder, findById, calls } = build();
    for (const ref of [
      "",
      "  ",
      "order-1",
      "0000000000004000800000000000f1",
      `${ORDER}x`,
      "'; drop table--",
    ]) {
      expect(await adapter.lockAndReadInTx(ref, TENANT, TX), ref).toBeNull();
      expect(await adapter.readInTx(ref, TENANT, TX), ref).toBeNull();
    }
    expect(lockOrder).not.toHaveBeenCalled();
    expect(findById).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("answers null and reads nothing more when the lock finds no order (unknown or another tenant's)", async () => {
    expect.hasAssertions();
    const { adapter, calls } = build({ exists: false });
    expect(await adapter.lockAndReadInTx(ORDER, TENANT, TX)).toBeNull();
    expect(calls).toEqual(["lock"]);
  });

  it("answers null when the locked row's order cannot be read for this tenant", async () => {
    expect.hasAssertions();
    const { adapter, findAllByOrderRefs } = build({ missingOrder: true });
    expect(await adapter.lockAndReadInTx(ORDER, TENANT, TX)).toBeNull();
    expect(findAllByOrderRefs).not.toHaveBeenCalled();
  });

  it("the lock is the FIRST call; aliases are discovered ONCE and reused for the fulfilment and ledger reads", async () => {
    expect.hasAssertions();
    const spellings = [ORDER, ` ${ORDER.toUpperCase()}`];
    const { adapter, calls, aliasesOf, findAllByOrderRefs, findOrderLedger } = build({
      aliases: spellings,
    });
    const facts = await adapter.lockAndReadInTx(ORDER, TENANT, TX);
    expect(calls).toEqual(["lock", "order", "aliases", "fulfilments", "ledger"]);
    expect(aliasesOf).toHaveBeenCalledTimes(1);
    expect(findAllByOrderRefs).toHaveBeenCalledWith(spellings, TENANT, TX);
    expect(findOrderLedger).toHaveBeenCalledWith(TENANT, spellings, TX);
    expect(facts?.orderRefAliases).toEqual(spellings);
  });

  it("maps lines canonically: lowercase uuid ref, product, variant or null, the units a return may claim", async () => {
    expect.hasAssertions();
    const facts = await build().adapter.lockAndReadInTx(ORDER, TENANT, TX);
    expect(facts?.lines).toEqual([
      {
        orderItemRef: LINE_1.toLowerCase(),
        productRef: "product-1",
        variantRef: null,
        quantity: 3,
      },
      {
        orderItemRef: "00000000-0000-4000-8000-0000000000a2",
        productRef: "product-2",
        variantRef: "v-2",
        quantity: 1,
      },
      // Kept with nothing left to return: an older return of this line must still find its line.
      {
        orderItemRef: "00000000-0000-4000-8000-0000000000a3",
        productRef: "product-3",
        variantRef: "v-3",
        quantity: 0,
      },
    ]);
  });

  it("open comes from the lock; it is informational — a closed (completed) order has no shipment evidence by itself", async () => {
    expect.hasAssertions();
    const closed = await build({
      open: false,
      history: ["created", "closed"],
    }).adapter.lockAndReadInTx(ORDER, TENANT, TX);
    expect(closed).toMatchObject({ open: false, cancelled: false, hasShipmentEvidence: false });
  });

  it("cancelled is true for a cancelled order, including one that was closed afterwards", async () => {
    expect.hasAssertions();
    const only = await build({
      open: false,
      history: ["created", "cancelled"],
    }).adapter.lockAndReadInTx(ORDER, TENANT, TX);
    const later = await build({
      open: false,
      history: ["created", "cancelled", "closed"],
    }).adapter.lockAndReadInTx(ORDER, TENANT, TX);
    expect(only?.cancelled).toBe(true);
    expect(later?.cancelled).toBe(true);
    expect(later?.hasShipmentEvidence).toBe(false);
  });

  it("shipment evidence: a matching order_shipment deduction", async () => {
    expect.hasAssertions();
    const facts = await build({ ledger: [{ kind: "order_shipment" }] }).adapter.lockAndReadInTx(
      ORDER,
      TENANT,
      TX,
    );
    expect(facts?.hasShipmentEvidence).toBe(true);
  });

  it("shipment evidence: an order_return row alone is NOT evidence of a shipment", async () => {
    expect.hasAssertions();
    const facts = await build({ ledger: [{ kind: "order_return" }] }).adapter.lockAndReadInTx(
      ORDER,
      TENANT,
      TX,
    );
    expect(facts?.hasShipmentEvidence).toBe(false);
  });

  it("shipment evidence: dispatchedAt, deliveredAt, or each proven pre-cutover dispatch status", async () => {
    expect.hasAssertions();
    const at = new Date("2026-12-01T00:00:00.000Z");
    const proofs: { dispatchedAt?: Date; deliveredAt?: Date; status?: string }[] = [
      { dispatchedAt: at },
      { deliveredAt: at },
      ...[
        "shipment_dispatched",
        "in_transit",
        "out_for_delivery",
        "delivered",
        "delivery_failed",
        "returned",
      ].map((status) => ({ status })),
    ];
    for (const proof of proofs) {
      const built = build({ fulfilments: [proof] });
      const facts = await built.adapter.lockAndReadInTx(ORDER, TENANT, TX);
      expect(facts?.hasShipmentEvidence, JSON.stringify(proof)).toBe(true);
      // evidence found in the fulfilments needs no ledger read
      expect(built.findOrderLedger).not.toHaveBeenCalled();
    }
  });

  it("shipment evidence: fulfilments that never left (created…packing_completed, shipment_created, tracking_assigned, failed, cancelled, closed) prove nothing", async () => {
    expect.hasAssertions();
    for (const status of [
      "created",
      "reservation_requested",
      "confirmed",
      "failed",
      "picking_started",
      "packing_completed",
      "shipment_created",
      "tracking_assigned",
      "cancelled",
      "closed",
    ]) {
      const facts = await build({ fulfilments: [{ status }] }).adapter.lockAndReadInTx(
        ORDER,
        TENANT,
        TX,
      );
      expect(facts?.hasShipmentEvidence, status).toBe(false);
    }
  });

  it("absent evidence: no fulfilments and no ledger rows ⇒ false (a legacy closed order with nothing recorded)", async () => {
    expect.hasAssertions();
    const facts = await build().adapter.lockAndReadInTx(ORDER, TENANT, TX);
    expect(facts?.hasShipmentEvidence).toBe(false);
  });

  it("a failed read propagates: unavailable facts are never read as 'nothing shipped'", async () => {
    expect.hasAssertions();
    await expect(
      build({ ledgerError: new Error("db down") }).adapter.lockAndReadInTx(ORDER, TENANT, TX),
    ).rejects.toThrow("db down");
  });
});

describe("ReturnOrderFactsAdapter.readInTx", () => {
  it("reads the same facts WITHOUT the lock; open comes from the history", async () => {
    expect.hasAssertions();
    const { adapter, lockOrder, calls } = build({ history: ["created", "closed"] });
    const facts = await adapter.readInTx(ORDER.toUpperCase(), TENANT, TX);
    expect(lockOrder).not.toHaveBeenCalled();
    expect(calls[0]).toBe("order");
    expect(facts).toMatchObject({ canonicalRef: ORDER, open: false, cancelled: false });
    const open = await build({ history: ["created"] }).adapter.readInTx(ORDER, TENANT, TX);
    expect(open?.open).toBe(true);
  });

  it("answers null for an order the tenant cannot read", async () => {
    expect.hasAssertions();
    expect(await build({ missingOrder: true }).adapter.readInTx(ORDER, TENANT, TX)).toBeNull();
  });
});

describe("alias readers", () => {
  it("the Prisma reader queries by tenant and canonical id, keeps only spellings that ARE the canonical up to case/whitespace, canonical first, de-duplicated", async () => {
    expect.hasAssertions();
    const queryRaw = vi.fn(async () => [
      { order_ref: ORDER.toUpperCase() },
      { order_ref: ` ${ORDER} ` },
      { order_ref: ORDER },
      { order_ref: "0000000a-0000-4000-8000-0000000000f1" }, // a DIFFERENT order that a sloppy query might return
      { order_ref: ORDER.toUpperCase() },
    ]);
    const aliases = await new PrismaOrderRefAliasReader().aliasesOf(TENANT, ORDER, {
      $queryRaw: queryRaw,
    });
    const call = queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
    expect(call.slice(1)).toEqual([TENANT, ORDER]);
    expect(call[0].join("?")).toContain('"tenant_id" = ?');
    expect(call[0].join("?")).toContain('lower(btrim("order_ref")) = ?');
    expect(aliases).toEqual([ORDER, ORDER.toUpperCase(), ` ${ORDER} `]);
  });

  it("the in-memory reader knows only the canonical id", async () => {
    expect.hasAssertions();
    expect(await new CanonicalOnlyAliasReader().aliasesOf(TENANT, ORDER)).toEqual([ORDER]);
  });
});
