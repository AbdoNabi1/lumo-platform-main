import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { createFakePrisma } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { CreateShipment } from "./application/create-shipment.use-case";
import { wireFulfillment } from "./composition";
import { lifecycleWiring } from "./testing/lifecycle-order-lines";
import { InMemoryOrderStockGate } from "./infrastructure/in-memory-port-adapters";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const FO = "00000000-0000-4000-8000-0000000000f1";
const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };
const ids: IdGenerator = { generate: () => crypto.randomUUID() };

/** R1: the PRODUCTION graph must not contain a fake carrier — proven by behaviour, not by an absent field. */
describe("wireFulfillment (Prisma graph) — no fake shipping provider", () => {
  function prismaGraph() {
    const fake = createFakePrisma();
    const wired = wireFulfillment({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      prisma: fake.database,
    });
    // A packed fulfilment, exactly where "Request shipment" used to fabricate a label.
    (fake.rowsOf("fulfillmentOrder") as Record<string, unknown>[]).push({
      id: FO,
      tenantId: TENANT,
      orderRef: "00000000-0000-4000-8000-000000000001",
      items: [{ productRef: "product-1", quantity: 1 }],
      status: "packing_completed",
      carrierReference: {},
      trackingNumber: null,
      packages: [],
      deliveredAt: null,
      manualCarrierName: null,
      trackingUrl: null,
      dispatchedAt: null,
      version: 4,
    });
    return { fake, wired };
  }

  it("a generic ship request answers 409 SHIPMENT_PROVIDER_UNAVAILABLE and writes nothing", async () => {
    const { fake, wired } = prismaGraph();
    const before = JSON.stringify(fake.rowsOf("fulfillmentOrder"));

    const response = await wired.fulfillment.ship({ tenantId: TENANT, fulfillmentOrderId: FO });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "SHIPMENT_PROVIDER_UNAVAILABLE",
      message: "SHIPMENT_PROVIDER_UNAVAILABLE: No carrier is connected for this shipment",
      retryable: false,
    });
    expect(JSON.stringify(fake.rowsOf("fulfillmentOrder"))).toBe(before);
    expect(fake.rowsOf("fulfillmentAttempt")).toHaveLength(0);
    expect(fake.rowsOf("outboxEntry")).toHaveLength(0);
    const everything = JSON.stringify([
      ...fake.rowsOf("fulfillmentOrder"),
      ...fake.rowsOf("fulfillmentAttempt"),
      ...fake.rowsOf("outboxEntry"),
    ]);
    expect(everything).not.toContain("offline-carrier");
    expect(everything).not.toContain("track-");
  });

  it("refuses for a fulfilment that does not exist too (the provider check comes first, nothing is read)", async () => {
    const { wired } = prismaGraph();

    const response = await wired.fulfillment.ship({
      tenantId: TENANT,
      fulfillmentOrderId: "00000000-0000-4000-8000-0000000000ff",
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "SHIPMENT_PROVIDER_UNAVAILABLE" });
  });

  it("a table refusal is still the table's, not the provider rule's, on the same graph", async () => {
    const { fake, wired } = prismaGraph();
    // the manual hand-off needs the order lock (raw SQL the fake does not model), so use a plain transition
    const response = await wired.fulfillment.advance({
      tenantId: TENANT,
      fulfillmentOrderId: FO,
      toStatus: "cancelled",
    });

    // packing_completed → cancelled is not in the table: refused by the table, NOT by the provider rule
    expect(response.status).toBe(409);
    expect(response.body).not.toMatchObject({ code: "SHIPMENT_PROVIDER_UNAVAILABLE" });
    expect(fake.rowsOf("fulfillmentOrder")).toHaveLength(1);
  });
});

describe("CreateShipment without a provider", () => {
  it("is refused as the FIRST statement: no repository read, no unit of work, no provider call", async () => {
    const findById = vi.fn();
    const run = vi.fn();
    const useCase = new CreateShipment({
      fulfillmentOrders: { findById } as never,
      unitOfWork: { run } as never,
      idGenerator: ids,
      clock,
      orderStockGate: new InMemoryOrderStockGate(),
    });

    const result = await useCase.execute({ tenantId: TENANT, fulfillmentOrderId: FO });

    expect(!result.ok && result.error.code).toBe("SHIPMENT_PROVIDER_UNAVAILABLE");
    expect(findById).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("wireFulfillment (in-memory graph) — the offline stub is still there for tests and local dev", () => {
  it("a generic ship request still succeeds against the in-memory graph", async () => {
    const wired = wireFulfillment({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      ...lifecycleWiring(),
    });
    const created = await wired.fulfillment.create({
      tenantId: TENANT,
      orderRef: "order-1",
      items: [{ productRef: "product-1", quantity: 1 }],
    });
    const id = (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
    await wired.fulfillment.reserve({ tenantId: TENANT, fulfillmentOrderId: id });
    for (const toStatus of [
      "picking_started",
      "picking_completed",
      "packing_started",
      "packing_completed",
    ] as const) {
      await wired.fulfillment.advance({ tenantId: TENANT, fulfillmentOrderId: id, toStatus });
    }

    const shipped = await wired.fulfillment.ship({ tenantId: TENANT, fulfillmentOrderId: id });

    expect(shipped.status).toBe(200);
    expect(shipped.body).toMatchObject({ status: "tracking_assigned" });
  });
});
