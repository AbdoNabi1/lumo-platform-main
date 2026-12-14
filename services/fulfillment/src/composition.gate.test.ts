import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { createFakePrisma } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { FULFILLMENT_TRANSACTION_OPTIONS, wireFulfillment } from "./composition";
import { lifecycleWiring } from "./testing/lifecycle-order-lines";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };
const ids: IdGenerator = { generate: () => crypto.randomUUID() };

describe("wireFulfillment — the Orders lock seam and the transaction budget", () => {
  it("exposes the repository the controller uses (both branches) for the cancellation cleanup", async () => {
    const memory = wireFulfillment({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      ...lifecycleWiring(),
    });
    const created = await memory.fulfillment.create({
      tenantId: TENANT,
      orderRef: "order-1",
      items: [{ productRef: "product-1", quantity: 1 }],
    });
    const id = (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;

    expect((await memory.fulfillmentOrders.findById(id, TENANT))?.orderRef).toBe("order-1");
    expect(await memory.fulfillmentOrders.findAllByOrderRef("order-1", TENANT)).toHaveLength(1);

    const prisma = wireFulfillment({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      prisma: createFakePrisma().database,
    });
    expect(typeof prisma.fulfillmentOrders.findAllByOrderRef).toBe("function");
  });

  it("the Prisma unit of work opens its transactions with the 30 s / 10 s budget", async () => {
    const { database } = createFakePrisma();
    const transaction = vi.fn((work: (tx: unknown) => Promise<unknown>, _options?: unknown) =>
      work(database),
    );
    const prisma = new Proxy(database as object, {
      get: (target, property, receiver) =>
        property === "$transaction" ? transaction : Reflect.get(target, property, receiver),
    }) as typeof database;
    const wired = wireFulfillment({
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      prisma,
    });

    await wired.fulfillment.advance({
      tenantId: TENANT,
      fulfillmentOrderId: "00000000-0000-4000-8000-0000000000ff",
      toStatus: "picking_started",
    });

    expect(FULFILLMENT_TRANSACTION_OPTIONS).toEqual({ timeoutMs: 30_000, maxWaitMs: 10_000 });
    expect(transaction).toHaveBeenCalled();
    expect(transaction.mock.calls[0]?.[1]).toEqual({ maxWait: 10_000, timeout: 30_000 });
  });
});
