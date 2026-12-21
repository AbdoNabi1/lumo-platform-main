import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireReturns } from "./composition";
import { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";
const LINE = "00000000-0000-4000-8000-000000000002";
const PRODUCT = "00000000-0000-4000-8000-000000000003";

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
  return wireReturns({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
    orders,
  });
}

async function newReturnId(app: ReturnType<typeof wire>): Promise<string> {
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

describe("returns (end to end)", () => {
  it("runs the full Sprint 4.11 RMA flow to refund, publishing canonical events", async () => {
    const app = wire();
    const id = await newReturnId(app);

    const decided = await app.returns.decision({
      tenantId: TENANT,
      returnId: id,
      approved: true,
    });
    expect(decided.status).toBe(200);
    expect((decided.body as { status: string }).status).toBe("approved");

    const rma = await app.returns.rma({ tenantId: TENANT, returnId: id, rmaNumber: "RMA-1" });
    expect(rma.status).toBe(200);
    expect((rma.body as { status: string }).status).toBe("rma_generated");

    const received = await app.returns.receive({
      tenantId: TENANT,
      returnId: id,
      source: "warehouse-1",
      callbackId: "cb-1",
    });
    expect(received.status).toBe(200);
    expect((received.body as { duplicate: boolean }).duplicate).toBe(false);
    expect((received.body as { status: string }).status).toBe("package_received");

    const inspected = await app.returns.inspection({
      tenantId: TENANT,
      returnId: id,
      itemRef: LINE,
      passed: true,
    });
    expect(inspected.status).toBe(200);

    const inspectionDone = await app.returns.advance({
      tenantId: TENANT,
      returnId: id,
      toStatus: "inspection_completed",
    });
    expect(inspectionDone.status).toBe(200);

    const accepted = await app.returns.accept({
      tenantId: TENANT,
      returnId: id,
      items: [{ orderItemRef: LINE, disposition: "restock" }],
    });
    expect(accepted.status).toBe(200);
    expect((accepted.body as { status: string }).status).toBe("items_accepted");

    const resolved = await app.returns.resolution({
      tenantId: TENANT,
      returnId: id,
      outcome: "refund",
      amountMinor: 1999,
      currency: "USD",
    });
    expect(resolved.status).toBe(200);
    expect((resolved.body as { status: string }).status).toBe("refund_requested");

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
    expect(app.deliveredEventTypes).toContain("returns.items.accepted");
    expect(app.deliveredEventTypes).toContain("returns.refund.requested");
  });

  it("getByOrder resolves the return request opened for an order (Phase A.30 admin panel)", async () => {
    const app = wire();
    const id = await newReturnId(app);

    const found = await app.returns.getByOrder({ tenantId: TENANT, orderRef: ORDER.toUpperCase() });
    expect(found.status).toBe(200);
    expect((found.body as { id: { toString(): string } }).id.toString()).toBe(id);

    const missing = await app.returns.getByOrder({
      tenantId: TENANT,
      orderRef: "00000000-0000-4000-8000-0000000000ff",
    });
    expect(missing.status).toBe(404);
    const freeText = await app.returns.getByOrder({ tenantId: TENANT, orderRef: "order-1" });
    expect(freeText.status).toBe(404);
  });

  it("inspection is idempotent by itemRef — a repeat call doesn't change the recorded result", async () => {
    const app = wire();
    const id = await newReturnId(app);
    await app.returns.decision({ tenantId: TENANT, returnId: id, approved: true });
    await app.returns.rma({ tenantId: TENANT, returnId: id, rmaNumber: "RMA-2" });
    await app.returns.receive({
      tenantId: TENANT,
      returnId: id,
      source: "warehouse-1",
      callbackId: "cb-2",
    });

    const first = await app.returns.inspection({
      tenantId: TENANT,
      returnId: id,
      itemRef: LINE,
      passed: true,
    });
    expect(first.status).toBe(200);
    const replay = await app.returns.inspection({
      tenantId: TENANT,
      returnId: id,
      itemRef: LINE,
      passed: false,
    });
    expect(replay.status).toBe(200);
    expect((replay.body as { status: string }).status).toBe("package_received");
  });

  it("warehouse-callback idempotency: first processed, replay deduped", async () => {
    const app = wire();
    const id = await newReturnId(app);
    await app.returns.decision({ tenantId: TENANT, returnId: id, approved: true });
    await app.returns.rma({ tenantId: TENANT, returnId: id, rmaNumber: "RMA-3" });

    const first = await app.returns.receive({
      tenantId: TENANT,
      returnId: id,
      source: "warehouse-1",
      callbackId: "cb-3",
    });
    expect((first.body as { duplicate: boolean }).duplicate).toBe(false);

    const replay = await app.returns.receive({
      tenantId: TENANT,
      returnId: id,
      source: "warehouse-1",
      callbackId: "cb-3",
    });
    expect(replay.status).toBe(200);
    expect((replay.body as { duplicate: boolean }).duplicate).toBe(true);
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
    expect((listed.body as { returns: unknown[] }).returns).toHaveLength(0);
  });
});
