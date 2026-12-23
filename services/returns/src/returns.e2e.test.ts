import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireReturns } from "./composition";
import { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";
import type { ReturnStockPort } from "./application/ports";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";
const LINE = "00000000-0000-4000-8000-000000000002";
const PRODUCT = "00000000-0000-4000-8000-000000000003";
const STAFF = "00000000-0000-4000-8000-000000000011";

function sequentialIds(): IdGenerator {
  let counter = 0;
  return {
    generate: () => `00000000-0000-4000-8000-0000000001${String((counter += 1)).padStart(2, "0")}`,
  };
}

const clock: Clock = { now: () => new Date("2026-07-12T00:00:00.000Z") };

function wire() {
  // the order the returns are opened for: Returns trusts ONLY what the order port says, never the request body
  const orders = new InMemoryReturnOrders();
  orders.seed(TENANT, ORDER, [
    { orderItemRef: LINE, productRef: PRODUCT, variantRef: null, quantity: 2 },
  ]);
  const ids = sequentialIds();
  const calls: string[] = [];
  const stock: ReturnStockPort = {
    preview: async () => {
      throw new Error("unavailable");
    },
    apply: async (request) => {
      calls.push(request.returnId);
      return {
        ok: true,
        lines: request.lines.map((line) => ({
          orderItemRef: line.orderItemRef,
          disposition: line.disposition,
          requestedQuantity: line.quantity,
          appliedQuantity: line.disposition === "restock" ? line.quantity : 0,
          outcome: line.disposition === "restock" ? "restocked" : "no_stock_effect",
          itemId: line.disposition === "restock" ? "0000000a-0000-4000-8000-0000000000aa" : null,
          warehouseId:
            line.disposition === "restock" ? "0000000b-0000-4000-8000-0000000000bb" : null,
        })),
      };
    },
  };
  return {
    ...wireReturns({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      orders,
      stock,
    }),
    ids,
    stockCalls: calls,
  };
}

type App = ReturnType<typeof wire>;

async function newReturnId(app: App): Promise<string> {
  const created = await app.returns.create({
    tenantId: TENANT,
    orderRef: ORDER,
    items: [
      {
        orderItemRef: LINE,
        productRef: PRODUCT,
        quantity: 1,
        reasonCode: "defective",
      },
    ],
  });
  expect(created.status).toBe(201);
  return (created.body as { returnId: string }).returnId;
}

async function atRmaGenerated(app: App): Promise<string> {
  const id = await newReturnId(app);
  expect(
    (await app.returns.decision({ tenantId: TENANT, returnId: id, approved: true })).status,
  ).toBe(200);
  expect(
    (await app.returns.rma({ tenantId: TENANT, returnId: id, rmaNumber: "RMA-1" })).status,
  ).toBe(200);
  return id;
}

async function atInspectionCompleted(app: App): Promise<string> {
  const id = await atRmaGenerated(app);
  expect(
    (await app.returns.markReceived({ tenantId: TENANT, returnId: id, actorId: STAFF })).status,
  ).toBe(200);
  const inspected = await app.returns.inspection({
    tenantId: TENANT,
    returnId: id,
    actorId: STAFF,
    itemRef: LINE,
    passed: true,
    confirmedQuantity: 1,
  });
  expect(inspected.status).toBe(200);
  expect((inspected.body as { completed: boolean }).completed).toBe(true);
  return id;
}

function body<T>(response: { body: unknown }): T {
  return response.body as T;
}

describe("returns (end to end)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("runs the full RMA flow to refund through the named actions, publishing canonical events", async () => {
    const app = wire();
    const id = await newReturnId(app);

    const decided = await app.returns.decision({ tenantId: TENANT, returnId: id, approved: true });
    expect(decided.status).toBe(200);
    expect(body<{ status: string }>(decided).status).toBe("approved");

    const rma = await app.returns.rma({ tenantId: TENANT, returnId: id, rmaNumber: "RMA-1" });
    expect(rma.status).toBe(200);
    expect(body<{ status: string }>(rma).status).toBe("rma_generated");

    const received = await app.returns.markReceived({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      note: "box intact",
    });
    expect(received.status).toBe(200);
    expect(body<{ duplicate: boolean; status: string }>(received)).toMatchObject({
      duplicate: false,
      status: "package_received",
    });

    const inspected = await app.returns.inspection({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      itemRef: LINE,
      passed: true,
      confirmedQuantity: 1,
    });
    expect(inspected.status).toBe(200);
    expect(body<{ completed: boolean; status: string }>(inspected)).toMatchObject({
      completed: true,
      status: "inspection_completed",
    });

    // The public legacy accept still refuses; the following versioned decision owns the stock decision.
    const legacyAccept = await app.returns.accept({ tenantId: TENANT, returnId: id });
    expect(legacyAccept.status).toBe(409);
    expect(body<{ code: string }>(legacyAccept).code).toBe("UPDATE_REQUIRED");
    expect((await app.repository.findById(id, TENANT))?.status.value).toBe("inspection_completed");
    const accepted = await app.returns.acceptDecision({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      items: [{ orderItemRef: LINE, disposition: "restock" }],
    });
    expect(accepted.status).toBe(200);
    expect(body<{ lines: unknown[] }>(accepted).lines).toHaveLength(1);
    expect(app.stockCalls).toEqual([id]);

    const resolved = await app.returns.resolution({
      tenantId: TENANT,
      returnId: id,
      outcome: "refund",
      amountMinor: 1999,
      currency: "USD",
    });
    expect(resolved.status).toBe(200);
    expect(body<{ status: string }>(resolved).status).toBe("refund_requested");

    const closed = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "closed",
    });
    expect(closed.status).toBe(200);

    expect(await app.drainOutbox()).toBeGreaterThan(0);
    expect(app.deliveredEventTypes).toContain("returns.request.approved");
    expect(app.deliveredEventTypes).toContain("returns.package.rma_generated");
    expect(app.deliveredEventTypes).toContain("returns.package.received");
    expect(app.deliveredEventTypes).toContain("returns.inspection.completed");
    expect(app.deliveredEventTypes).toContain("returns.items.accepted");
    expect(app.deliveredEventTypes).toContain("returns.refund.requested");
  });

  it("getByOrder resolves the return request opened for an order (Phase A.30 admin panel)", async () => {
    const app = wire();
    const id = await newReturnId(app);

    const found = await app.returns.getByOrder({ tenantId: TENANT, orderRef: ORDER.toUpperCase() });
    expect(found.status).toBe(200);
    expect(body<{ id: { toString(): string } }>(found).id.toString()).toBe(id);

    const missing = await app.returns.getByOrder({
      tenantId: TENANT,
      orderRef: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(missing.status).toBe(404);
    const freeText = await app.returns.getByOrder({ tenantId: TENANT, orderRef: "order-1" });
    expect(freeText.status).toBe(404);
  });

  it("inspection: an exact repeat replays, a changed result conflicts with what is stored, a wrong quantity or unknown line is a 422", async () => {
    const app = wire();
    const id = await atRmaGenerated(app);
    await app.returns.markReceived({ tenantId: TENANT, returnId: id, actorId: STAFF });
    const input = {
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      itemRef: LINE,
      confirmedQuantity: 1,
    };

    const first = await app.returns.inspection({ ...input, passed: true });
    expect(first.status).toBe(200);
    const replay = await app.returns.inspection({ ...input, passed: true });
    expect(replay.status).toBe(200);
    expect(body<{ changed: boolean }>(replay).changed).toBe(false);

    const changed = await app.returns.inspection({ ...input, passed: false });
    expect(changed.status).toBe(409);
    expect(body<{ code: string; details: unknown }>(changed)).toMatchObject({
      code: "RETURN_INSPECTION_CONFLICT",
      details: { itemRef: LINE, stored: { passed: true, note: null } },
    });

    expect(
      (await app.returns.inspection({ ...input, passed: true, confirmedQuantity: 2 })).status,
    ).toBe(422);
    expect(
      (
        await app.returns.inspection({
          ...input,
          passed: true,
          itemRef: "00000000-0000-4000-8000-0000000000ee",
        })
      ).status,
    ).toBe(422);
  });

  it("mark-received: replays identical facts without rewriting, conflicts on a changed note; the legacy receive dedups by its own callback", async () => {
    const app = wire();
    const id = await atRmaGenerated(app);
    const first = await app.returns.markReceived({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      note: "a",
    });
    expect(body<{ duplicate: boolean }>(first).duplicate).toBe(false);
    const replay = await app.returns.markReceived({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      note: "a",
    });
    expect(replay.status).toBe(200);
    expect(body<{ duplicate: boolean }>(replay).duplicate).toBe(true);
    const changed = await app.returns.markReceived({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      note: "b",
    });
    expect(changed.status).toBe(409);

    const other = wire();
    const otherId = await atRmaGenerated(other);
    const legacy = {
      tenantId: TENANT,
      returnId: otherId,
      actorId: STAFF,
      source: "warehouse-1",
      callbackId: "cb-3",
    };
    const firstLegacy = await other.returns.receive(legacy);
    expect(body<{ duplicate: boolean; status: string }>(firstLegacy)).toMatchObject({
      duplicate: false,
      status: "package_received",
    });
    const replayLegacy = await other.returns.receive(legacy);
    expect(replayLegacy.status).toBe(200);
    expect(body<{ duplicate: boolean }>(replayLegacy).duplicate).toBe(true);
    expect((await other.repository.findById(otherId, TENANT))?.receipt?.kind).toBe(
      "legacy_staff_receipt",
    );
  });

  it("a legacy receipt never backs a restock until staff re-attest it as manual", async () => {
    const app = wire();
    const id = await atRmaGenerated(app);
    await app.returns.receive({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      source: "warehouse-1",
      callbackId: "cb-9",
    });
    await app.returns.inspection({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      itemRef: LINE,
      passed: true,
      confirmedQuantity: 1,
    });
    const restock = {
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      items: [{ orderItemRef: LINE, disposition: "restock" }],
    };
    const refused = await app.returns.acceptDecision(restock);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "RETURN_EVIDENCE_MISSING" });
    expect(app.stockCalls).toEqual([]);
    expect((await app.repository.findById(id, TENANT))?.status.value).toBe("inspection_completed");

    const reattested = await app.returns.markReceived({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
    });
    expect(reattested.status).toBe(200);
    expect((await app.returns.acceptDecision(restock)).status).toBe(200);
    expect(app.stockCalls).toEqual([id]);
    expect((await app.repository.findById(id, TENANT))?.status.value).toBe("items_accepted");
  });

  it("reject-items rejects the inspected items with the actor and note and never invents evidence", async () => {
    const app = wire();
    const id = await atInspectionCompleted(app);
    const rejected = await app.returns.rejectItems({
      tenantId: TENANT,
      returnId: id,
      actorId: STAFF,
      note: "damaged",
    });
    expect(rejected.status).toBe(200);
    expect(body<{ status: string }>(rejected).status).toBe("items_rejected");
    const stored = await app.repository.findById(id, TENANT);
    expect(stored?.rejection?.note).toBe("damaged");
    const closed = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "closed",
    });
    expect(closed.status).toBe(200);
  });

  it("the generic transition refuses every named edge and only closes", async () => {
    const app = wire();
    const id = await newReturnId(app);
    const approve = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "approved",
    });
    expect(approve.status).toBe(409);
    expect(body<{ code: string; details: unknown }>(approve)).toMatchObject({
      code: "USE_NAMED_ACTION",
      details: { fromStatus: "requested", toStatus: "approved", action: "decision" },
    });
    const bypass = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "inspection_completed",
    });
    expect(bypass.status).toBe(409);
    expect(body<{ code: string }>(bypass).code).toBe("BUSINESS_RULE");
    expect((await app.repository.findById(id, TENANT))?.status.value).toBe("requested");
  });

  it("rejects an illegal transition (409)", async () => {
    const app = wire();
    const id = await newReturnId(app);
    const response = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "rma_generated",
    });
    expect(response.status).toBe(409);
  });

  it("returns 404 for an unknown return request", async () => {
    const app = wire();
    const response = await app.returns.advance({
      tenantId: TENANT,
      returnId: "missing",
      toStatus: "approved",
    });
    expect(response.status).toBe(404);
  });

  it("rejects an empty item list at creation (422)", async () => {
    const app = wire();
    const response = await app.returns.create({
      tenantId: TENANT,
      orderRef: ORDER,
      items: [],
    });
    expect(response.status).toBe(422);
  });

  it("create is refused for an unseeded order (404) and writes nothing", async () => {
    const app = wire();
    const response = await app.returns.create({
      tenantId: TENANT,
      orderRef: "00000000-0000-4000-8000-0000000000ee",
      items: [{ orderItemRef: LINE, productRef: PRODUCT, quantity: 1, reasonCode: "defective" }],
    });
    expect(response.status).toBe(404);
    const other = await app.returns.create({
      tenantId: "tenant-b",
      orderRef: ORDER,
      items: [{ orderItemRef: LINE, productRef: PRODUCT, quantity: 1, reasonCode: "defective" }],
    });
    expect(other.status).toBe(404);
    expect((await app.returns.listByOrder({ tenantId: TENANT, orderRef: ORDER })).status).toBe(200);
    const listed = await app.returns.listByOrder({ tenantId: TENANT, orderRef: ORDER });
    expect(body<{ returns: unknown[] }>(listed).returns).toHaveLength(0);
  });
});
