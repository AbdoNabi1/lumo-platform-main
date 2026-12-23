import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as InventoryModule from "@platform/inventory";
import type { WiredInventory } from "@platform/inventory";
import type {
  ReturnListResult,
  ReturnsController,
  ReturnStockPort,
  ReturnStockRequest,
} from "@platform/returns";
import { isValidAcceptPreview } from "@platform/returns";
import type { WiredAdmin } from "./composition";
import { ReturnRestockCoordinator } from "./infrastructure/cross-context/return-restock-coordinator";
import { findConstructionTimeTenants } from "./tenant-mode-guard";
import {
  adminStaff,
  buildOrdersAdmin,
  HARNESS_TENANT,
  placeTestOrderWithLines,
} from "./http/testing/orders-harness";
import { controllerDriver, seedSingleVariantProduct } from "./http/testing/seed-catalog";
import { controllerStockDriver, seedStock } from "./http/testing/seed-stock";

/** The REAL `wireInventory`, remembered so the test can record a shipment in the very ledger the coordinator reads. */
const wiring = vi.hoisted(() => ({ inventory: undefined as unknown as WiredInventory }));
vi.mock("@platform/inventory", async (importOriginal) => {
  const actual = await importOriginal<typeof InventoryModule>();
  return {
    ...actual,
    wireInventory: (deps: Parameters<typeof actual.wireInventory>[0]) => {
      wiring.inventory = actual.wireInventory(deps);
      return wiring.inventory;
    },
  };
});

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const returnsOf = (admin: WiredAdmin): ReturnsController =>
  (admin.returns as unknown as { readonly returns: ReturnsController }).returns;

/** A recording wrapper around the REAL coordinator (the `wrapReturnStockPort` seam, like `wrapStockCleanupRunner`). */
function recordingSeam() {
  const seen: {
    real?: ReturnStockPort;
    applied: ReturnStockRequest[];
    previewed: ReturnStockRequest[];
  } = {
    applied: [],
    previewed: [],
  };
  const wrap = (real: ReturnStockPort): ReturnStockPort => {
    seen.real = real;
    return {
      preview: (request, tx) => {
        seen.previewed.push(request);
        return real.preview(request, tx);
      },
      apply: (request, tx) => {
        seen.applied.push(request);
        return real.apply(request, tx);
      },
    };
  };
  return { seen, wrap };
}

/** A shipped order (a REAL stock row, a recorded `order_shipment` deduction) whose single line is fully inspected. */
async function inspectedReturn(admin: WiredAdmin, options: { shipped: boolean }) {
  const product = await seedSingleVariantProduct(
    controllerDriver(admin.publicReads.products, HARNESS_TENANT),
    "SKU-STOCK-1",
    1000,
    "EGP",
  );
  const warehouseId = await seedStock(
    controllerStockDriver(admin.inventory, adminStaff, HARNESS_TENANT),
    { productId: product.productId, variantId: product.variantId, quantity: 5 },
  );
  const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
    { productId: product.productId, quantity: 2, variantRef: product.variantId },
  ]);
  const line = lineRefs[0] ?? "";
  const [row] = await wiring.inventory.inventoryItemRepository.findByProduct(
    product.productId,
    HARNESS_TENANT,
  );
  if (row === undefined) throw new Error("fixture: no stock row");
  if (options.shipped) {
    const claimed = await wiring.inventory.adjustmentLog.claimOrderShipment(
      {
        id: "00000000-0000-4000-8000-0000000000d1",
        tenantId: HARNESS_TENANT,
        itemId: row.id.toString(),
        productRef: product.productId,
        variantRef: product.variantId,
        warehouseId,
        kind: "order_shipment",
        reason: "correction",
        delta: -2,
        onHandAfter: 3,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef: orderId,
        fulfillmentOrderId: "00000000-0000-4000-8000-0000000000e1",
      },
      HARNESS_TENANT,
      undefined,
    );
    expect(claimed).toBe(true);
  }
  const raw = returnsOf(admin);
  const created = await raw.create({
    tenantId: HARNESS_TENANT,
    orderRef: orderId,
    items: [{ orderItemRef: line, quantity: 2, reasonCode: "defective" }],
  });
  expect(created.status).toBe(201);
  const returnId = (created.body as { returnId: string }).returnId;
  const base = { tenantId: HARNESS_TENANT, returnId };
  await raw.decision({ ...base, approved: true });
  await raw.rma({ ...base, rmaNumber: "RMA-1" });
  await raw.markReceived({ ...base, actorId: "staff-1" });
  await raw.inspection({
    ...base,
    actorId: "staff-1",
    itemRef: line,
    confirmedQuantity: 2,
    passed: true,
  });
  return { raw, orderId, line, returnId, product, warehouseId, row };
}

const onHandOf = async (productId: string): Promise<number> => {
  const [row] = await wiring.inventory.inventoryItemRepository.findByProduct(
    productId,
    HARNESS_TENANT,
  );
  return row?.stockLevel.onHand ?? -1;
};

describe("wireAdmin injects the REAL returns stock coordinator (no acceptance stub)", () => {
  it("a restock decision on an order that never shipped is a real answer — no_recorded_deduction, no stock written — not RESTOCK_UNAVAILABLE", async () => {
    const admin = buildOrdersAdmin();
    const { raw, line, returnId, product } = await inspectedReturn(admin, { shipped: false });

    const accepted = await raw.acceptDecision({
      tenantId: HARNESS_TENANT,
      returnId,
      actorId: "staff-1",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });

    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      status: "items_accepted",
      replay: false,
      lines: [
        {
          orderItemRef: line,
          disposition: "restock",
          requestedQuantity: 2,
          appliedQuantity: 0,
          outcome: "no_recorded_deduction",
          itemId: null,
          warehouseId: null,
        },
      ],
    });
    expect(await onHandOf(product.productId)).toBe(5);
  });

  it("a restock decision on a shipped order puts the units back on the row the order's ledger took them from and writes the order_return ledger row", async () => {
    const admin = buildOrdersAdmin();
    const { raw, orderId, line, returnId, product, warehouseId, row } = await inspectedReturn(
      admin,
      { shipped: true },
    );

    const accepted = await raw.acceptDecision({
      tenantId: HARNESS_TENANT,
      returnId,
      actorId: "staff-1",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });

    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      status: "items_accepted",
      lines: [
        {
          outcome: "restocked",
          requestedQuantity: 2,
          appliedQuantity: 2,
          itemId: row.id.toString(),
          warehouseId,
        },
      ],
    });
    expect(await onHandOf(product.productId)).toBe(7);
    const ledger = await wiring.inventory.orderLedger.findOrderLedger(
      HARNESS_TENANT,
      [orderId],
      undefined,
    );
    expect(ledger.map((entry) => [entry.kind, entry.delta])).toEqual([
      ["order_shipment", -2],
      ["order_return", 2],
    ]);
    expect(ledger[1]).toMatchObject({
      itemId: row.id.toString(),
      orderRef: orderId,
      returnRequestId: returnId,
      actorId: "staff-1",
      reason: "return_restock",
    });
  });

  it("wrapReturnStockPort receives the real coordinator and the wrapped port is the one the decision and the list use", async () => {
    const { seen, wrap } = recordingSeam();
    const admin = buildOrdersAdmin({ wrapReturnStockPort: wrap });
    const { raw, orderId, line, returnId } = await inspectedReturn(admin, { shipped: false });
    expect(typeof seen.real?.apply).toBe("function");
    expect(typeof seen.real?.preview).toBe("function");

    // the list previews through the wrapped port, with the authenticated actor, and the answer is publishable
    const listed = await raw.listByOrder({
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
      actorId: "staff-1",
    });
    expect(listed.status).toBe(200);
    const body = listed.body as ReturnListResult;
    expect(seen.previewed).toHaveLength(1);
    const entry = body.acceptPreviews[returnId];
    expect(entry).not.toEqual({ unavailable: true });
    expect(isValidAcceptPreview(entry, seen.previewed[0]?.lines ?? [])).toBe(true);
    expect(entry).toMatchObject({
      lines: [{ orderItemRef: line, poolState: "absent", shipmentPending: false }],
    });

    const accepted = await raw.acceptDecision({
      tenantId: HARNESS_TENANT,
      returnId,
      actorId: "staff-1",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });
    expect(accepted.status).toBe(200);
    expect(seen.applied).toHaveLength(1);
    expect(seen.applied[0]).toMatchObject({
      tenantId: HARNESS_TENANT,
      returnId,
      orderRef: orderId,
      orderRefAliases: [orderId],
      actorId: "staff-1",
    });
  });

  it("the list of a SHIPPED order publishes an eligible preview (candidate, name, known manual advisory) through the in-memory graph — not unavailable", async () => {
    const { seen, wrap } = recordingSeam();
    const admin = buildOrdersAdmin({ wrapReturnStockPort: wrap });
    const { raw, orderId, line, returnId, product, warehouseId, row } = await inspectedReturn(
      admin,
      { shipped: true },
    );
    const manual = (delta: number, variantRef: string, n: number) =>
      wiring.inventory.adjustmentLog.record(
        [
          {
            id: id(0xb00 + n),
            tenantId: HARNESS_TENANT,
            itemId: row.id.toString(),
            productRef: product.productId,
            variantRef,
            warehouseId,
            kind: "receive",
            reason: "return_restock",
            delta,
            onHandAfter: 10,
            reservedAfter: 0,
            actorId: "staff-1",
            note: null,
          },
        ],
        HARNESS_TENANT,
        undefined,
      );

    const list = async () => {
      const listed = await raw.listByOrder({
        tenantId: HARNESS_TENANT,
        orderRef: orderId,
        actorId: "staff-1",
      });
      expect(listed.status).toBe(200);
      return (listed.body as ReturnListResult).acceptPreviews[returnId];
    };

    const first = await list();
    expect(first).not.toEqual({ unavailable: true });
    expect(isValidAcceptPreview(first, seen.previewed[0]?.lines ?? [])).toBe(true);
    expect(first).toMatchObject({
      lines: [
        {
          orderItemRef: line,
          poolState: "eligible",
          shipmentPending: false,
          candidates: [{ itemId: row.id.toString(), warehouseId, remaining: 2 }],
          // nothing was added by hand: a KNOWN zero (the log was read), not an absence
          manualReturnRestock: {
            state: "known",
            quantity: 0,
            scope: "variant_since_first_shipment",
          },
        },
      ],
    });

    // a manual return_restock addition of THIS variant counts; another variant's does not
    await manual(3, product.variantId, 1);
    await manual(7, id(0x999), 2);
    const second = await list();
    expect(second).toMatchObject({
      lines: [{ manualReturnRestock: { state: "known", quantity: 3 } }],
    });
  });

  it("a legacy NON-UUID stock location: the list shows the line as REVIEW (publishable, no candidates) and the restock decision is a typed 409 RETURN_REVIEW_REQUIRED — never a 500, nothing written", async () => {
    const admin = buildOrdersAdmin();
    const product = await seedSingleVariantProduct(
      controllerDriver(admin.publicReads.products, HARNESS_TENANT),
      "SKU-LEGACY-WH",
      1000,
      "EGP",
    );
    // Inventory accepts any nonblank location string, so staff stock can sit at a text id the registry cannot hold
    const received = await admin.inventory.receiveStock(adminStaff, {
      tenantId: HARNESS_TENANT,
      productId: product.productId,
      variantId: product.variantId,
      warehouseId: "wh-legacy-1",
      quantity: 5,
    });
    expect(received.status).toBeLessThan(300);
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: product.productId, quantity: 2, variantRef: product.variantId },
    ]);
    const line = lineRefs[0] ?? "";
    const [row] = await wiring.inventory.inventoryItemRepository.findByProduct(
      product.productId,
      HARNESS_TENANT,
    );
    if (row === undefined) throw new Error("fixture: no stock row");
    expect(row.warehouseId.toString()).toBe("wh-legacy-1");
    await wiring.inventory.adjustmentLog.claimOrderShipment(
      {
        id: id(0xd7),
        tenantId: HARNESS_TENANT,
        itemId: row.id.toString(),
        productRef: product.productId,
        variantRef: product.variantId,
        warehouseId: "wh-legacy-1",
        kind: "order_shipment",
        reason: "correction",
        delta: -2,
        onHandAfter: 3,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef: orderId,
        fulfillmentOrderId: id(0xe7),
      },
      HARNESS_TENANT,
      undefined,
    );
    const raw = returnsOf(admin);
    const created = await raw.create({
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
      items: [{ orderItemRef: line, quantity: 2, reasonCode: "defective" }],
    });
    const returnId = (created.body as { returnId: string }).returnId;
    const base = { tenantId: HARNESS_TENANT, returnId };
    await raw.decision({ ...base, approved: true });
    await raw.rma({ ...base, rmaNumber: "RMA-1" });
    await raw.markReceived({ ...base, actorId: "staff-1" });
    await raw.inspection({
      ...base,
      actorId: "staff-1",
      itemRef: line,
      confirmedQuantity: 2,
      passed: true,
    });

    const listed = await raw.listByOrder({
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
      actorId: "staff-1",
    });
    const entry = (listed.body as ReturnListResult).acceptPreviews[returnId];
    expect(entry).not.toEqual({ unavailable: true });
    expect(isValidAcceptPreview(entry, [{ orderItemRef: line, quantity: 2 }])).toBe(true);
    expect(entry).toMatchObject({
      lines: [{ orderItemRef: line, poolState: "review", candidates: [], shipmentPending: false }],
    });

    const refused = await raw.acceptDecision({
      tenantId: HARNESS_TENANT,
      returnId,
      actorId: "staff-1",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "RETURN_REVIEW_REQUIRED",
      details: {
        reasons: [
          {
            code: "UNREPRESENTABLE_LOCATION",
            reason: "unrepresentable_location",
            orderItemRef: line,
          },
        ],
      },
    });
    expect(await onHandOf(product.productId)).toBe(5);
    const ledger = await wiring.inventory.orderLedger.findOrderLedger(
      HARNESS_TENANT,
      [orderId],
      undefined,
    );
    expect(ledger.map((entry) => entry.kind)).toEqual(["order_shipment"]);
  });

  it("the coordinator is reachable in the composed returns graph and no object there carries a construction-time tenant (the multi-tenant boot guard walks it)", () => {
    const admin = buildOrdersAdmin();
    const stock = (
      returnsOf(admin) as unknown as {
        readonly deps: { readonly acceptItems: { readonly deps: { readonly stock: unknown } } };
      }
    ).deps.acceptItems.deps.stock;
    expect(stock).toBeInstanceOf(ReturnRestockCoordinator);
    expect(findConstructionTimeTenants(admin.returns)).toEqual([]);
  });

  it("a replacement stock port really is used instead: its (distinguishable) refusal reaches the caller and nothing is accepted", async () => {
    const pending = [id(0x501)];
    const refusing: ReturnStockPort = {
      preview: () => Promise.reject(new Error("no preview")),
      apply: () =>
        Promise.resolve({
          ok: false,
          refusal: { code: "SHIPMENT_STOCK_PENDING", fulfilmentIds: pending },
        }),
    };
    const admin = buildOrdersAdmin({ wrapReturnStockPort: () => refusing });
    const { raw, line, returnId, product } = await inspectedReturn(admin, { shipped: true });

    const refused = await raw.acceptDecision({
      tenantId: HARNESS_TENANT,
      returnId,
      actorId: "staff-1",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      details: { fulfilmentIds: pending },
    });
    expect(await onHandOf(product.productId)).toBe(5);
  });
});
