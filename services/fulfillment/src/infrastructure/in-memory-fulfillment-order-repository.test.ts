import { beforeEach, describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { FulfillmentEventTranslator } from "./fulfillment-event-translator";
import { InMemoryFulfillmentOrderRepository } from "./in-memory-fulfillment-order-repository";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const ids = { generate: () => "evt" };

function repo(): InMemoryFulfillmentOrderRepository {
  return new InMemoryFulfillmentOrderRepository({
    outbox: new OutboxWriter({
      store: new InMemoryOutboxStore(),
      translator: new FulfillmentEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => new Date(0) },
      producer: "fulfillment",
    }),
    context: rootEventContext(ids),
  });
}

function fulfilment(id: string, orderRef: string): FulfillmentOrder {
  const product = ProductRef.create("product-1");
  if (!product.ok) throw new Error("fixture");
  const item = FulfillmentItem.create(product.value, 1);
  if (!item.ok) throw new Error("fixture");
  return FulfillmentOrder.create(UniqueEntityId.from(id), orderRef, [item.value]);
}

const idOf = (order: FulfillmentOrder | null | undefined) => order?.id.toString();

describe("InMemoryFulfillmentOrderRepository — deterministic (createdAt, id) order", () => {
  it("without seeded times, insertion order is opening order, oldest first", async () => {
    const store = repo();
    // Ids deliberately NOT in insertion order: only the opening time may decide.
    await store.save(fulfilment("fo-z", "order-1"), TENANT);
    await store.save(fulfilment("fo-a", "order-1"), TENANT);
    await store.save(fulfilment("fo-m", "order-1"), TENANT);

    expect((await store.findAllByOrderRef("order-1", TENANT)).map(idOf)).toEqual([
      "fo-z",
      "fo-a",
      "fo-m",
    ]);
    expect(idOf(await store.findByOrderRef("order-1", TENANT))).toBe("fo-m");
    expect(idOf((await store.findByOrderRefs(["order-1"], TENANT)).get("order-1"))).toBe("fo-m");
  });

  it("equal opening times fall back to the id: reverse insertion still reads id-ascending", async () => {
    const store = repo();
    const sameInstant = new Date("2026-12-13T10:00:00.000Z");
    for (const id of ["fo-c", "fo-a", "fo-b"]) {
      await store.save(fulfilment(id, "order-1"), TENANT);
      store.seedOpenedAt(id, TENANT, sameInstant);
    }

    expect((await store.findAllByOrderRef("order-1", TENANT)).map(idOf)).toEqual([
      "fo-a",
      "fo-b",
      "fo-c",
    ]);
    // The deterministic newest is the highest id, exactly like `ORDER BY created_at DESC, id DESC`.
    expect(idOf(await store.findByOrderRef("order-1", TENANT))).toBe("fo-c");
    const batch = await store.findAllByOrderRefs(["order-1"], TENANT);
    expect(batch.get("order-1")?.map(idOf)).toEqual(["fo-a", "fo-b", "fo-c"]);
  });

  it("a seeded earlier opening time sorts before a later insertion", async () => {
    const store = repo();
    await store.save(fulfilment("fo-late", "order-1"), TENANT);
    await store.save(fulfilment("fo-early", "order-1"), TENANT);
    store.seedOpenedAt("fo-early", TENANT, new Date("2001-01-01T00:00:00.000Z"));

    expect((await store.findAllByOrderRef("order-1", TENANT)).map(idOf)).toEqual([
      "fo-early",
      "fo-late",
    ]);
  });

  it("re-saving an existing fulfilment keeps its opening position", async () => {
    const store = repo();
    const first = fulfilment("fo-1", "order-1");
    await store.save(first, TENANT);
    await store.save(fulfilment("fo-2", "order-1"), TENANT);
    await store.save(first, TENANT);

    expect((await store.findAllByOrderRef("order-1", TENANT)).map(idOf)).toEqual(["fo-1", "fo-2"]);
  });

  it("findAllByOrderRefs groups per order, drops orders without fulfilments and stays tenant-scoped", async () => {
    const store = repo();
    await store.save(fulfilment("fo-1", "order-1"), TENANT);
    await store.save(fulfilment("fo-2", "order-2"), TENANT);
    await store.save(fulfilment("fo-3", "order-1"), "tenant-b");

    const found = await store.findAllByOrderRefs(
      ["order-1", "order-2", "order-9", "order-1"],
      TENANT,
    );

    expect([...found.keys()].sort()).toEqual(["order-1", "order-2"]);
    expect(found.get("order-1")?.map(idOf)).toEqual(["fo-1"]);
    expect((await store.findAllByOrderRefs([], TENANT)).size).toBe(0);
  });
});
