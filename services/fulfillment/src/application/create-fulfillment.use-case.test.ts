import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { ConcurrencyError, type DomainError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { wireFulfillment } from "../composition";
import { FulfillmentRefusalError } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { FulfillmentStatus } from "../domain/value-objects/fulfillment-status";
import {
  InMemoryOrderLines,
  InMemoryOrderStockGate,
} from "../infrastructure/in-memory-port-adapters";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { present } from "../interfaces/presenter";
import { fixtureId } from "../testing/quantity-fixtures";
import { CreateFulfillment, type CreateFulfillmentInput } from "./create-fulfillment.use-case";
import type { OrderLineFact, OrderLinesPort, OrderStockGatePort } from "./ports";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = fixtureId(1);
const OTHER_TENANT = fixtureId(2);
const ORDER = fixtureId(11);
const LINE_A = fixtureId(101);
const LINE_B = fixtureId(102);
const PRODUCT_A = fixtureId(201);
const PRODUCT_B = fixtureId(202);

const LINES: readonly OrderLineFact[] = [
  { orderItemRef: LINE_A, productRef: PRODUCT_A, variantRef: null, quantity: 5 },
  { orderItemRef: LINE_B, productRef: PRODUCT_B, variantRef: fixtureId(301), quantity: 3 },
];

const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => fixtureId(900 + (counter += 1)) };
}

interface Harness {
  readonly useCase: CreateFulfillment;
  readonly repo: FulfillmentOrderRepository;
  readonly drainOutbox: () => Promise<number>;
  readonly events: string[];
  readonly gate: InMemoryOrderStockGate;
  readonly lines: InMemoryOrderLines;
  readonly saves: () => number;
}

function harness(
  options: {
    readonly partialEnabled?: boolean;
    readonly saveFault?: (attempt: number, repo: FulfillmentOrderRepository) => Promise<void>;
  } = {},
): Harness {
  const wired = wireFulfillment({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
  });
  const events: string[] = [];
  const lines = new InMemoryOrderLines().seed(TENANT, ORDER, LINES);
  const recordingLines: OrderLinesPort = {
    linesOfInTx: (orderRef, tenantId, tx) => {
      events.push("lines");
      return lines.linesOfInTx(orderRef, tenantId, tx);
    },
  };
  const memoryGate = new InMemoryOrderStockGate();
  const gate: OrderStockGatePort = {
    scope: (tenantId) => {
      events.push("scope");
      return memoryGate.scope(tenantId);
    },
    lock: (orderRef) => {
      events.push("lock");
      return memoryGate.lock(orderRef);
    },
  };
  let saves = 0;
  const repo: FulfillmentOrderRepository = {
    save: async (order, tenantId, tx) => {
      events.push("save");
      saves += 1;
      if (options.saveFault !== undefined) await options.saveFault(saves, wired.fulfillmentOrders);
      await wired.fulfillmentOrders.save(order, tenantId, tx);
    },
    findById: (id, tenantId, tx) => wired.fulfillmentOrders.findById(id, tenantId, tx),
    findByOrderRef: (ref, tenantId, tx) =>
      wired.fulfillmentOrders.findByOrderRef(ref, tenantId, tx),
    findAllByOrderRef: (ref, tenantId, tx) => {
      events.push("fulfilments");
      return wired.fulfillmentOrders.findAllByOrderRef(ref, tenantId, tx);
    },
    findByOrderRefs: (refs, tenantId, tx) =>
      wired.fulfillmentOrders.findByOrderRefs(refs, tenantId, tx),
    findAllByOrderRefs: (refs, tenantId, tx) =>
      wired.fulfillmentOrders.findAllByOrderRefs(refs, tenantId, tx),
  };
  const useCase = new CreateFulfillment({
    fulfillmentOrders: repo,
    unitOfWork: new InMemoryUnitOfWork(),
    idGenerator: sequentialIds(),
    clock,
    orderLines: recordingLines,
    orderStockGate: gate,
    partialFulfillmentEnabled: options.partialEnabled ?? false,
  });
  return {
    useCase,
    repo: wired.fulfillmentOrders,
    drainOutbox: wired.drainOutbox,
    events,
    gate: memoryGate,
    lines,
    saves: () => saves,
  };
}

const create = (
  h: Harness,
  items: CreateFulfillmentInput["items"],
  extra: Partial<CreateFulfillmentInput> = {},
) => h.useCase.execute({ tenantId: TENANT, orderRef: ORDER, items, ...extra });

const a = (quantity: number) => ({ productRef: PRODUCT_A, quantity, orderItemRef: LINE_A });
const stored = (h: Harness) => h.repo.findAllByOrderRef(ORDER, TENANT);

function errorOf(result: { readonly ok: boolean; readonly error?: DomainError }): DomainError {
  if (result.ok || result.error === undefined) throw new Error("expected an error result");
  return result.error;
}

function refusalCode(result: { readonly ok: boolean; readonly error?: DomainError }): string {
  const error = errorOf(result);
  return error instanceof FulfillmentRefusalError ? error.refusalCode : error.code;
}

describe("CreateFulfillment — the locked transaction", () => {
  it("runs scope → lock → lines → fulfilments → save, in that order, once", async () => {
    const h = harness();

    const result = await create(h, [a(2)]);

    expect(result.ok).toBe(true);
    expect(h.events).toEqual(["scope", "lock", "lines", "fulfilments", "save"]);
    expect(h.gate.calls.map((call) => call.kind)).toEqual(["scope", "lock"]);
    expect(h.lines.reads).toEqual([{ orderRef: ORDER, tenantId: TENANT, tx: undefined }]);
  });

  it("answers a missing order with a non-disclosing 404 and reads/writes nothing after the lock", async () => {
    const h = harness();
    h.gate.missingOrders.add(ORDER);

    const result = await create(h, [a(1)]);

    expect(present(result, 201).status).toBe(404);
    expect(h.events).toEqual(["scope", "lock"]);
    expect(await stored(h)).toHaveLength(0);
  });

  it("answers an order the lines reader does not know (another tenant's) with the same 404", async () => {
    const h = harness();

    const result = await create(h, [a(1)], { tenantId: OTHER_TENANT });

    const response = present(result, 201);
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: "NOT_FOUND", message: "Order not found" });
    expect(h.events).toEqual(["scope", "lock", "lines"]);
    expect(await h.repo.findAllByOrderRef(ORDER, OTHER_TENANT)).toHaveLength(0);
  });

  it("refuses a cancelled or closed order ORDER_NOT_OPEN (409) before reading any fact", async () => {
    const h = harness();
    h.gate.closedOrders.add(ORDER);

    const result = await create(h, [a(1)]);

    expect(refusalCode(result)).toBe("ORDER_NOT_OPEN");
    expect(present(result, 201).status).toBe(409);
    expect(h.events).toEqual(["scope", "lock"]);
    expect(await stored(h)).toHaveLength(0);
  });

  it("a lines-read failure propagates, rolls nothing forward and writes no fulfilment or outbox row", async () => {
    const h = harness();
    h.lines.failWith = new Error("orders down");

    await expect(create(h, [a(1)])).rejects.toThrow("orders down");

    expect(h.events).toEqual(["scope", "lock", "lines"]);
    expect(await stored(h)).toHaveLength(0);
    expect(await h.drainOutbox()).toBe(0);
  });

  it("validates the request purely, touching no store: empty, zero, negative and fractional quantities are 422", async () => {
    const h = harness();

    const empty = await create(h, []);
    const results = await Promise.all(
      [0, -1, 1.5].map((quantity) => create(h, [{ productRef: PRODUCT_A, quantity }])),
    );

    expect(present(empty, 201).status).toBe(422);
    for (const result of results) expect(present(result, 201).status).toBe(422);
    expect(h.events).toEqual([]);
    expect(h.gate.calls).toEqual([]);
  });

  it("opens ONE fulfilment per request and raises no creation event (bare create emits nothing)", async () => {
    const h = harness({ partialEnabled: true });

    const result = await create(h, [a(2)]);

    expect(result.ok).toBe(true);
    expect(await stored(h)).toHaveLength(1);
    expect(await h.drainOutbox()).toBe(0);
  });
});

describe("CreateFulfillment — canonical items and capacity", () => {
  it("persists the order's canonical refs and variant for a ref-less item", async () => {
    const h = harness();

    const result = await create(h, [{ productRef: PRODUCT_B, quantity: 2 }]);

    expect(result.ok).toBe(true);
    const [fulfilment] = await stored(h);
    expect(fulfilment?.items.map((i) => [i.orderItemRef, i.variantRef, i.quantity])).toEqual([
      [LINE_B, fixtureId(301), 2],
    ]);
  });

  it("sums duplicate entries of one line into ONE persisted entry", async () => {
    const h = harness();

    const result = await create(h, [a(2), a(3)]);

    expect(result.ok).toBe(true);
    const [fulfilment] = await stored(h);
    expect(fulfilment?.items).toHaveLength(1);
    expect(fulfilment?.items[0]?.quantity).toBe(5);
  });

  it("refuses duplicate entries whose sum exceeds capacity OVER_FULFILLMENT and writes nothing", async () => {
    const h = harness();

    const result = await create(h, [a(3), a(3)]);

    expect(refusalCode(result)).toBe("OVER_FULFILLMENT");
    expect(present(result, 201).status).toBe(409);
    expect(await stored(h)).toHaveLength(0);
    expect(h.saves()).toBe(0);
  });

  it("accepts exactly the capacity and refuses one over", async () => {
    const h = harness();

    expect(refusalCode(await create(h, [a(6)]))).toBe("OVER_FULFILLMENT");
    expect((await create(h, [a(5)])).ok).toBe(true);
  });

  it("refuses an unknown or ambiguous item as a field validation error (422), never OVER_FULFILLMENT", async () => {
    const h = harness();

    const unknown = await create(h, [{ productRef: fixtureId(209), quantity: 1 }]);
    const wrongRef = await create(h, [
      { productRef: PRODUCT_A, quantity: 1, orderItemRef: LINE_B },
    ]);

    expect(present(unknown, 201).status).toBe(422);
    expect(present(wrongRef, 201).status).toBe(422);
    expect(await stored(h)).toHaveLength(0);
  });

  it("a failed fulfilment keeps its allocation: the replacement is refused until the failed one is cancelled", async () => {
    const h = harness({ partialEnabled: true });
    const product = ProductRef.create(PRODUCT_A);
    if (!product.ok) throw new Error("invalid fixture");
    const item = FulfillmentItem.create(product.value, 5, { orderItemRef: LINE_A });
    if (!item.ok) throw new Error("invalid fixture");
    const failed = FulfillmentOrder.reconstitute(
      UniqueEntityId.from(fixtureId(401)),
      ORDER,
      [item.value],
      FulfillmentStatus.from("failed"),
      3,
    );
    await h.repo.save(failed, TENANT);

    expect(refusalCode(await create(h, [a(1)]))).toBe("OVER_FULFILLMENT");

    const cancelled = await h.repo.findById(fixtureId(401), TENANT);
    if (cancelled === null) throw new Error("missing fixture");
    cancelled.cancel(fixtureId(950), clock.now());
    await h.repo.save(cancelled, TENANT);

    expect((await create(h, [a(5)])).ok).toBe(true);
  });

  it("legacy ref-less data blocks only the affected product", async () => {
    const h = harness({ partialEnabled: true });
    // Two lines of the same product make a ref-less legacy item ambiguous.
    h.lines.seed(TENANT, ORDER, [
      { orderItemRef: LINE_A, productRef: PRODUCT_A, variantRef: fixtureId(311), quantity: 3 },
      {
        orderItemRef: fixtureId(103),
        productRef: PRODUCT_A,
        variantRef: fixtureId(312),
        quantity: 2,
      },
      { orderItemRef: LINE_B, productRef: PRODUCT_B, variantRef: null, quantity: 3 },
    ]);
    const product = ProductRef.create(PRODUCT_A);
    if (!product.ok) throw new Error("invalid fixture");
    const legacyItem = FulfillmentItem.create(product.value, 1);
    if (!legacyItem.ok) throw new Error("invalid fixture");
    await h.repo.save(
      FulfillmentOrder.reconstitute(
        UniqueEntityId.from(fixtureId(402)),
        ORDER,
        [legacyItem.value],
        FulfillmentStatus.from("confirmed"),
        1,
      ),
      TENANT,
    );

    const blocked = await create(h, [{ productRef: PRODUCT_A, quantity: 1, orderItemRef: LINE_A }]);
    const unaffected = await create(h, [
      { productRef: PRODUCT_B, quantity: 3, orderItemRef: LINE_B },
    ]);

    expect(refusalCode(blocked)).toBe("LEGACY_FULFILMENT_AMBIGUOUS");
    expect(present(blocked, 201).status).toBe(409);
    expect(unaffected.ok).toBe(true);
  });
});

describe("CreateFulfillment — PARTIAL_FULFILLMENT_ENABLED", () => {
  it("flag off, quantity-5 line: create 2 ok → 1 is PARTIAL_FULFILLMENT_DISABLED → 5 is OVER_FULFILLMENT", async () => {
    const h = harness({ partialEnabled: false });

    expect((await create(h, [a(2)])).ok).toBe(true);
    const second = await create(h, [a(1)]);
    expect(refusalCode(second)).toBe("PARTIAL_FULFILLMENT_DISABLED");
    expect(present(second, 201).status).toBe(409);
    expect(refusalCode(await create(h, [a(5)]))).toBe("OVER_FULFILLMENT");
    expect(await stored(h)).toHaveLength(1);
  });

  it("flag off: a first WHOLE create then any positive request is OVER_FULFILLMENT (not DISABLED)", async () => {
    const h = harness({ partialEnabled: false });

    expect((await create(h, [a(5)])).ok).toBe(true);
    expect(refusalCode(await create(h, [a(1)]))).toBe("OVER_FULFILLMENT");
  });

  it("flag off: cancelled history does not count, so a new create is allowed again", async () => {
    const h = harness({ partialEnabled: false });
    const first = await create(h, [a(2)]);
    if (!first.ok) throw new Error("fixture create failed");
    const order = await h.repo.findById(first.value.fulfillmentOrderId, TENANT);
    if (order === null) throw new Error("missing fixture");
    order.requestReservation(fixtureId(951), clock.now());
    order.failReservation("no stock", fixtureId(952), clock.now());
    order.cancel(fixtureId(953), clock.now());
    await h.repo.save(order, TENANT);

    expect((await create(h, [a(5)])).ok).toBe(true);
  });

  it("flag on: 2-of-5 then 3-of-5 both succeed and the third positive request is OVER_FULFILLMENT", async () => {
    const h = harness({ partialEnabled: true });

    expect((await create(h, [a(2)])).ok).toBe(true);
    expect((await create(h, [a(3)])).ok).toBe(true);
    expect(refusalCode(await create(h, [a(1)]))).toBe("OVER_FULFILLMENT");
    expect(await stored(h)).toHaveLength(2);
  });
});

describe("CreateFulfillment — bounded whole-attempt retry", () => {
  it("repeats the WHOLE attempt after a concurrency conflict and re-reads the changed state (no cached remaining)", async () => {
    const h = harness({
      partialEnabled: true,
      saveFault: async (attempt, repo) => {
        if (attempt !== 1) return;
        // A competing create wins while our first attempt is mid-flight.
        const product = ProductRef.create(PRODUCT_A);
        if (!product.ok) throw new Error("invalid fixture");
        const item = FulfillmentItem.create(product.value, 5, { orderItemRef: LINE_A });
        if (!item.ok) throw new Error("invalid fixture");
        await repo.save(
          FulfillmentOrder.create(UniqueEntityId.from(fixtureId(403)), ORDER, [item.value]),
          TENANT,
        );
        throw new ConcurrencyError("conflict");
      },
    });

    const result = await create(h, [a(3)]);

    // Attempt 1 would have fit (nothing allocated when it read); attempt 2 re-read and refused.
    expect(refusalCode(result)).toBe("OVER_FULFILLMENT");
    expect(h.events.filter((e) => e === "scope")).toHaveLength(2);
    expect(h.events.filter((e) => e === "fulfilments")).toHaveLength(2);
    expect(await stored(h)).toHaveLength(1);
  });

  it("a thrown non-retryable error is not retried", async () => {
    const h = harness({
      saveFault: () => Promise.reject(new Error("unique violation")),
    });

    await expect(create(h, [a(1)])).rejects.toThrow("unique violation");
    expect(h.saves()).toBe(1);
  });

  it("gives up after the bound (5 attempts) and surfaces the conflict", async () => {
    const h = harness({ saveFault: () => Promise.reject(new ConcurrencyError("again")) });

    await expect(create(h, [a(1)])).rejects.toBeInstanceOf(ConcurrencyError);
    expect(h.saves()).toBe(5);
  });

  it("result-channel refusals are returned, never retried", async () => {
    const h = harness();
    await create(h, [a(5)]);
    const before = h.events.filter((e) => e === "scope").length;

    const result = await create(h, [a(1)]);

    expect(refusalCode(result)).toBe("OVER_FULFILLMENT");
    expect(h.events.filter((e) => e === "scope").length - before).toBe(1);
  });
});
