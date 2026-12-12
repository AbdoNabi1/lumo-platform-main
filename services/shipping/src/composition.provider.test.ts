import { beforeEach, describe, expect, it } from "vitest";
import { createFakePrisma } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireShipping } from "./composition";
import { fixedClock, sequentialIds } from "./testing/carrier-doubles";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const SHIPMENT = "00000000-0000-4000-8000-0000000000e1";

const base = () => ({
  serializer: new InMemoryEventSerializer(),
  idGenerator: sequentialIds(),
  clock: fixedClock(),
});

/** R1: the PRODUCTION graph must not contain a fake carrier — proven by behaviour, not by an absent field. */
describe("wireShipping (Prisma graph) — no fake carrier provider", () => {
  function prismaGraph() {
    const fake = createFakePrisma();
    const wired = wireShipping({ ...base(), prisma: fake.database });
    (fake.rowsOf("shipment") as Record<string, unknown>[]).push({
      id: SHIPMENT,
      tenantId: TENANT,
      fulfillmentRef: "00000000-0000-4000-8000-0000000000f1",
      packages: [],
      status: "created",
      idempotencyKey: null,
      carrier: null,
      carrierService: null,
      label: {},
      trackingNumber: null,
      trackingEvents: [],
      deliveryEstimate: {},
      deliveredAt: null,
      version: 1,
    });
    return { fake, wired };
  }

  function stored(fake: ReturnType<typeof createFakePrisma>): string {
    return JSON.stringify([
      ...fake.rowsOf("shipment"),
      ...fake.rowsOf("shippingAttempt"),
      ...fake.rowsOf("outboxEntry"),
    ]);
  }

  it("a generic label request answers 409 SHIPMENT_PROVIDER_UNAVAILABLE and writes nothing", async () => {
    const { fake, wired } = prismaGraph();
    const before = stored(fake);

    const response = await wired.shipping.createLabel({ tenantId: TENANT, shipmentId: SHIPMENT });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: "SHIPMENT_PROVIDER_UNAVAILABLE",
      message: "SHIPMENT_PROVIDER_UNAVAILABLE: No carrier is connected for this shipment",
    });
    expect(stored(fake)).toBe(before);
    expect(stored(fake)).not.toContain("offline-carrier");
    expect(stored(fake)).not.toContain("track-");
  });

  it("a void is refused the same way — a stub void is never reported as a real cancellation", async () => {
    const { fake, wired } = prismaGraph();
    const before = stored(fake);

    const response = await wired.shipping.voidLabel({ tenantId: TENANT, shipmentId: SHIPMENT });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "SHIPMENT_PROVIDER_UNAVAILABLE" });
    expect(stored(fake)).toBe(before);
  });

  it("the check comes first: an unknown shipment is refused identically, nothing is read", async () => {
    const { wired } = prismaGraph();

    const response = await wired.shipping.createLabel({
      tenantId: TENANT,
      shipmentId: "00000000-0000-4000-8000-0000000000ff",
    });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "SHIPMENT_PROVIDER_UNAVAILABLE" });
  });
});

describe("wireShipping (in-memory graph) — the offline stub is still there for tests and local dev", () => {
  it("a generic label request still succeeds and a void still works", async () => {
    const wired = wireShipping(base());
    const created = await wired.shipping.create({
      tenantId: TENANT,
      fulfillmentRef: "00000000-0000-4000-8000-0000000000f1",
      packages: [{ reference: "pkg-1", itemRefs: ["product-1"], weightGrams: 500 }],
    } as never);
    expect(created.status).toBe(201);
    const shipmentId = (created.body as { shipmentId: string }).shipmentId;

    const labelled = await wired.shipping.createLabel({ tenantId: TENANT, shipmentId });
    const voided = await wired.shipping.voidLabel({ tenantId: TENANT, shipmentId });

    expect(labelled.status).toBe(200);
    expect(voided.status).toBe(200);
  });
});
