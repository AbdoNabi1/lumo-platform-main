import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireFulfillment } from "../composition";
import { lifecycleWiring } from "../testing/lifecycle-order-lines";
import type { FulfillmentOrder } from "../domain/fulfillment-order";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT_A = "00000000-0000-4000-8000-0000000000a1";
const TENANT_B = "00000000-0000-4000-8000-0000000000b2";
const ORDER = "00000000-0000-4000-8000-000000000001";
const OTHER_ORDER = "00000000-0000-4000-8000-000000000002";

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => `id-${(counter += 1)}` };
}

const clock: Clock = { now: () => new Date("2026-07-12T00:00:00.000Z") };

function wire() {
  return wireFulfillment({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
    ...lifecycleWiring(),
  });
}

async function open(app: ReturnType<typeof wire>, tenantId: string, orderRef: string) {
  const created = await app.fulfillment.create({
    tenantId,
    orderRef,
    items: [{ productRef: "product-1", quantity: 1 }],
  });
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

describe("GetFulfillmentById", () => {
  it("returns the aggregate of this tenant", async () => {
    const app = wire();
    const id = await open(app, TENANT_A, ORDER);

    const found = await app.fulfillment.getById({ tenantId: TENANT_A, fulfillmentOrderId: id });

    expect(found.status).toBe(200);
    expect((found.body as FulfillmentOrder).orderRef).toBe(ORDER);
  });

  it("answers 404 for an unknown id and for another tenant's id (no existence leak)", async () => {
    const app = wire();
    const id = await open(app, TENANT_A, ORDER);

    const other = await app.fulfillment.getById({ tenantId: TENANT_B, fulfillmentOrderId: id });
    const unknown = await app.fulfillment.getById({
      tenantId: TENANT_A,
      fulfillmentOrderId: "nope",
    });

    expect(other.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(JSON.stringify(other.body)).toBe(JSON.stringify(unknown.body));
  });
});

describe("ListFulfillmentsByOrder", () => {
  it("returns every fulfilment of the order, oldest first, tenant-scoped", async () => {
    const app = wire();
    const first = await open(app, TENANT_A, ORDER);
    await open(app, TENANT_A, OTHER_ORDER);
    const second = await open(app, TENANT_A, ORDER);
    await open(app, TENANT_B, ORDER);

    const listed = await app.fulfillment.listByOrder({ tenantId: TENANT_A, orderRef: ORDER });

    expect(listed.status).toBe(200);
    expect((listed.body as FulfillmentOrder[]).map((order) => order.id.toString())).toEqual([
      first,
      second,
    ]);
  });

  it("is an empty list for an order with no fulfilment (never a 404)", async () => {
    const app = wire();

    const listed = await app.fulfillment.listByOrder({ tenantId: TENANT_A, orderRef: ORDER });

    expect(listed).toEqual({ status: 200, body: [] });
  });
});
