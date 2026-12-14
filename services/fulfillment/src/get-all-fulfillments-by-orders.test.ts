import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireFulfillment } from "./composition";
import type { FulfillmentOrder } from "./domain/fulfillment-order";
import { lifecycleWiring } from "./testing/lifecycle-order-lines";

beforeEach(() => {
  expect.hasAssertions();
});

function sequentialIds(): IdGenerator {
  let counter = 0;
  return {
    generate: () => `00000000-0000-4000-8000-${String((counter += 1)).padStart(12, "0")}`,
  };
}

const clock: Clock = { now: () => new Date("2026-12-13T00:00:00.000Z") };

function wire() {
  return wireFulfillment({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
    ...lifecycleWiring(),
  });
}

type App = ReturnType<typeof wire>;

async function open(app: App, tenantId: string, orderRef: string, quantity = 1): Promise<string> {
  const created = await app.fulfillment.create({
    tenantId,
    orderRef,
    items: [{ productRef: "product-1", quantity }],
  });
  expect(created.status).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

async function allOf(app: App, tenantId: string, orderRefs: readonly string[]) {
  const response = await app.fulfillment.getAllByOrders({ tenantId, orderRefs });
  expect(response.status).toBe(200);
  return response.body as ReadonlyMap<string, readonly FulfillmentOrder[]>;
}

describe("getAllByOrders — EVERY fulfilment of each order of a page, in one read (wave 3b-1b-2)", () => {
  it("groups all fulfilments per order, oldest first; orders without one are absent", async () => {
    const app = wire();
    const first = await open(app, "tenant-a", "order-1", 2);
    await open(app, "tenant-a", "order-3");
    const second = await open(app, "tenant-a", "order-1", 3);

    const found = await allOf(app, "tenant-a", ["order-1", "order-2", "order-3"]);

    expect([...found.keys()].sort()).toEqual(["order-1", "order-3"]);
    expect(found.get("order-1")?.map((f) => f.id.toString())).toEqual([first, second]);
    expect(found.get("order-3")).toHaveLength(1);
    expect(found.has("order-2")).toBe(false);
  });

  it("is tenant-scoped: another shop's fulfilments for the same order ref are never returned", async () => {
    const app = wire();
    await open(app, "tenant-a", "order-1");

    expect((await allOf(app, "tenant-b", ["order-1"])).size).toBe(0);
    expect((await allOf(app, "tenant-a", ["order-1"])).get("order-1")).toHaveLength(1);
  });

  it("an empty list of orders is an empty answer, and duplicate refs are read once", async () => {
    const app = wire();
    await open(app, "tenant-a", "order-1");

    expect((await allOf(app, "tenant-a", [])).size).toBe(0);
    expect((await allOf(app, "tenant-a", ["order-1", "order-1"])).get("order-1")).toHaveLength(1);
  });

  it("the batch aggregates carry no attempt log, the detail read keeps it", async () => {
    const app = wire();
    const id = await open(app, "tenant-a", "order-1");
    await app.fulfillment.reserve({ tenantId: "tenant-a", fulfillmentOrderId: id });

    const batch = (await allOf(app, "tenant-a", ["order-1"])).get("order-1")?.[0];
    const detail = await app.fulfillmentOrders.findById(id, "tenant-a");

    expect(batch?.status.value).toBe("confirmed");
    expect(batch?.attempts).toEqual([]);
    expect(detail?.attempts.length).toBeGreaterThan(0);
  });

  it("a failing repository read fails the call; it is never answered as an empty map", async () => {
    const app = wire();
    const failing = Object.create(app.fulfillmentOrders) as typeof app.fulfillmentOrders;
    failing.findAllByOrderRefs = () => Promise.reject(new Error("db down"));
    const { GetAllFulfillmentsByOrders } =
      await import("./application/get-all-fulfillments-by-orders.use-case");

    await expect(
      new GetAllFulfillmentsByOrders({ fulfillmentOrders: failing }).execute({
        tenantId: "tenant-a",
        orderRefs: ["order-1"],
      }),
    ).rejects.toThrow("db down");
  });
});
