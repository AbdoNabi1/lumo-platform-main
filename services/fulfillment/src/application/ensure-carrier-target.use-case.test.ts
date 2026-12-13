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
import { CarrierReference, TrackingNumber } from "../domain/value-objects/fulfillment-refs";
import {
  FulfillmentStatus,
  type FulfillmentStatusValue,
} from "../domain/value-objects/fulfillment-status";
import {
  InMemoryOrderLines,
  InMemoryOrderStockGate,
} from "../infrastructure/in-memory-port-adapters";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { present } from "../interfaces/presenter";
import { fixtureId } from "../testing/quantity-fixtures";
import { CreateFulfillment } from "./create-fulfillment.use-case";
import { EnsureCarrierTarget } from "./ensure-carrier-target.use-case";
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
const VARIANT_B = fixtureId(301);

const LINES: readonly OrderLineFact[] = [
  { orderItemRef: LINE_A, productRef: PRODUCT_A, variantRef: null, quantity: 5 },
  { orderItemRef: LINE_B, productRef: PRODUCT_B, variantRef: VARIANT_B, quantity: 3 },
];

const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };
const DISPATCHED = new Date("2026-12-01T10:00:00.000Z");

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => fixtureId(900 + (counter += 1)) };
}

interface Harness {
  readonly ensure: EnsureCarrierTarget;
  readonly manual: CreateFulfillment;
  readonly repo: FulfillmentOrderRepository;
  readonly drainOutbox: () => Promise<number>;
  readonly events: string[];
  readonly gate: InMemoryOrderStockGate;
  readonly lines: InMemoryOrderLines;
  readonly saves: () => number;
}

function harness(
  options: {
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
  const shared = {
    fulfillmentOrders: repo,
    unitOfWork: new InMemoryUnitOfWork(),
    idGenerator: sequentialIds(),
    clock,
    orderLines: recordingLines,
    orderStockGate: gate,
  };
  return {
    ensure: new EnsureCarrierTarget(shared),
    manual: new CreateFulfillment({ ...shared, partialFulfillmentEnabled: true }),
    repo: wired.fulfillmentOrders,
    drainOutbox: wired.drainOutbox,
    events,
    gate: memoryGate,
    lines,
    saves: () => saves,
  };
}

const ensure = (h: Harness, tenantId = TENANT) => h.ensure.execute({ tenantId, orderRef: ORDER });
const stored = (h: Harness) => h.repo.findAllByOrderRef(ORDER, TENANT);

function must<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("invalid fixture");
  return result.value;
}

interface SeedExtra {
  readonly dispatchedAt?: Date;
  readonly label?: string;
}

/** Persists a fulfilment AT `status` (reconstituted). `quantities` = [lineA qty, lineB qty]. */
async function seed(
  h: Harness,
  n: number,
  status: FulfillmentStatusValue,
  quantities: readonly [number, number],
  extra: SeedExtra = {},
): Promise<string> {
  const items: FulfillmentItem[] = [];
  const [qa, qb] = quantities;
  if (qa > 0) {
    items.push(
      must(
        FulfillmentItem.create(must(ProductRef.create(PRODUCT_A)), qa, { orderItemRef: LINE_A }),
      ),
    );
  }
  if (qb > 0) {
    items.push(
      must(
        FulfillmentItem.create(must(ProductRef.create(PRODUCT_B)), qb, {
          orderItemRef: LINE_B,
          variantRef: VARIANT_B,
        }),
      ),
    );
  }
  const id = fixtureId(400 + n);
  await h.repo.save(
    FulfillmentOrder.reconstitute(
      UniqueEntityId.from(id),
      ORDER,
      items,
      FulfillmentStatus.from(status),
      1,
      {
        ...(extra.dispatchedAt === undefined ? {} : { dispatchedAt: extra.dispatchedAt }),
        ...(extra.label === undefined
          ? {}
          : {
              carrierReference: must(CarrierReference.create("bosta", `del-${n}`)),
              trackingNumber: must(TrackingNumber.create(extra.label)),
            }),
      },
    ),
    TENANT,
  );
  return id;
}

function errorOf(result: { readonly ok: boolean; readonly error?: DomainError }): DomainError {
  if (result.ok || result.error === undefined) throw new Error("expected an error result");
  return result.error;
}
function refusalCode(result: { readonly ok: boolean; readonly error?: DomainError }): string {
  const error = errorOf(result);
  return error instanceof FulfillmentRefusalError ? error.refusalCode : error.code;
}

describe("EnsureCarrierTarget — create the full target under the order lock", () => {
  it("creates ONE full target (the order's canonical lines) in the locked transaction when none exists", async () => {
    const h = harness();

    const result = await ensure(h);

    const output = must(result);
    expect(output).toMatchObject({ status: "created", created: true });
    expect(output.trackingNumber).toBeUndefined();
    expect(h.events).toEqual(["scope", "lock", "lines", "fulfilments", "save"]);
    const [target] = await stored(h);
    expect(await stored(h)).toHaveLength(1);
    expect(target?.id.toString()).toBe(output.fulfillmentOrderId);
    expect(
      target?.items.map((item) => [
        item.orderItemRef,
        item.productRef.value,
        item.variantRef,
        item.quantity,
      ]),
    ).toEqual([
      [LINE_A, PRODUCT_A, undefined, 5],
      [LINE_B, PRODUCT_B, VARIANT_B, 3],
    ]);
    // Bare create emits no event (same-tx outbox writer, empty collection).
    expect(await h.drainOutbox()).toBe(0);
  });

  it("creates a new full target when only cancelled / closed never-shipped history exists", async () => {
    const h = harness();
    await seed(h, 1, "cancelled", [2, 0]);
    await seed(h, 2, "closed", [5, 3]);

    const output = must(await ensure(h));

    expect(output.created).toBe(true);
    expect(await stored(h)).toHaveLength(3);
  });

  it("a second call reuses the target it just created (void / relabel retry): same id, no new row", async () => {
    const h = harness();
    const first = must(await ensure(h));
    const saves = h.saves();

    const second = must(await ensure(h));
    const third = must(await ensure(h));

    expect(second).toMatchObject({ fulfillmentOrderId: first.fulfillmentOrderId, created: false });
    expect(third.fulfillmentOrderId).toBe(first.fulfillmentOrderId);
    expect(h.saves()).toBe(saves);
    expect(await stored(h)).toHaveLength(1);
  });

  it("answers a missing order and another tenant's order with the same 404 and writes nothing", async () => {
    const h = harness();
    h.gate.missingOrders.add(ORDER);
    const missing = await ensure(h);
    expect(present(missing, 200).status).toBe(404);
    expect(h.events).toEqual(["scope", "lock"]);

    const foreign = await ensure(harness(), OTHER_TENANT);
    expect(present(foreign, 200).status).toBe(404);
    expect(h.saves()).toBe(0);
  });
});

describe("EnsureCarrierTarget — reuse the single whole-order target", () => {
  it.each([
    "created",
    "failed",
    "reservation_requested",
    "confirmed",
    "picking_started",
    "picking_completed",
    "packing_started",
    "packing_completed",
    "shipment_created",
    "tracking_assigned",
  ] as const)("returns the one whole target at %s without writing", async (status) => {
    const h = harness();
    const id = await seed(h, 1, status, [5, 3]);

    const output = must(await ensure(h));

    expect(output).toEqual({ fulfillmentOrderId: id, status, created: false });
    expect(h.saves()).toBe(0); // seeds go straight to the store; the use case saved nothing
    expect(h.events.at(-1)).toBe("fulfilments");
  });

  it("hands on the label's tracking number of an attached target (for the detach logic)", async () => {
    const h = harness();
    const id = await seed(h, 1, "tracking_assigned", [5, 3], { label: "5108002" });

    expect(must(await ensure(h))).toEqual({
      fulfillmentOrderId: id,
      status: "tracking_assigned",
      trackingNumber: "5108002",
      created: false,
    });
  });

  it("a FAILED whole-order target is the eligible target (O-1), cancelled history alongside", async () => {
    const h = harness();
    await seed(h, 1, "cancelled", [1, 0]);
    const failed = await seed(h, 2, "failed", [5, 3]);

    expect(must(await ensure(h)).fulfillmentOrderId).toBe(failed);
  });
});

describe("EnsureCarrierTarget — CARRIER_PARTIAL_UNSUPPORTED and the other refusals write nothing", () => {
  type Seeder = (h: Harness) => Promise<unknown>;
  const refused: readonly (readonly [string, Seeder, string])[] = [
    [
      "a dispatched partial + a remainder-only target",
      async (h) => {
        await seed(h, 1, "shipment_dispatched", [2, 0], { dispatchedAt: DISPATCHED });
        await seed(h, 2, "created", [3, 3]);
      },
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "a returned partial + a remainder-only target",
      async (h) => {
        await seed(h, 1, "returned", [2, 0], { dispatchedAt: DISPATCHED });
        await seed(h, 2, "confirmed", [3, 3]);
      },
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "two pre-dispatch partials",
      async (h) => {
        await seed(h, 1, "created", [2, 0]);
        await seed(h, 2, "created", [3, 3]);
      },
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "one pre-dispatch partial only (not whole)",
      (h) => seed(h, 1, "created", [2, 0]),
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "a partial target short on one line",
      (h) => seed(h, 1, "confirmed", [5, 2]),
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "a dispatched whole-order fulfilment (shipped units)",
      (h) => seed(h, 1, "shipment_dispatched", [5, 3], { dispatchedAt: DISPATCHED }),
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
    [
      "a cancelled history + a dispatched partial + remainder target",
      async (h) => {
        await seed(h, 1, "cancelled", [1, 0]);
        await seed(h, 2, "delivered", [2, 0], { dispatchedAt: DISPATCHED });
        await seed(h, 3, "created", [3, 3]);
      },
      "CARRIER_PARTIAL_UNSUPPORTED",
    ],
  ];

  it.each(refused)(
    "%s => 409 %s... with no fulfilment or outbox row written",
    async (_name, seeder, code) => {
      const h = harness();
      await seeder(h);
      const before = (await stored(h)).length;
      const savesBefore = h.saves();

      const result = await ensure(h);

      expect(refusalCode(result)).toBe(code);
      const response = present(result, 200);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code });
      expect((await stored(h)).length).toBe(before);
      expect(h.saves()).toBe(savesBefore);
    },
  );

  it("blocked legacy data (a ref-less item that matches two lines) => LEGACY_FULFILMENT_AMBIGUOUS (409)", async () => {
    const h = harness();
    h.lines.seed(TENANT, ORDER, [
      { orderItemRef: LINE_A, productRef: PRODUCT_A, variantRef: fixtureId(311), quantity: 3 },
      {
        orderItemRef: fixtureId(103),
        productRef: PRODUCT_A,
        variantRef: fixtureId(312),
        quantity: 2,
      },
    ]);
    const legacy = must(FulfillmentItem.create(must(ProductRef.create(PRODUCT_A)), 1));
    await h.repo.save(
      FulfillmentOrder.reconstitute(
        UniqueEntityId.from(fixtureId(410)),
        ORDER,
        [legacy],
        FulfillmentStatus.from("confirmed"),
        1,
      ),
      TENANT,
    );
    const savesBefore = h.saves();

    const result = await ensure(h);

    expect(refusalCode(result)).toBe("LEGACY_FULFILMENT_AMBIGUOUS");
    expect(present(result, 200).status).toBe(409);
    expect(h.saves()).toBe(savesBefore);
  });

  it("a cancelled / closed order => ORDER_NOT_OPEN before any fact is read", async () => {
    const h = harness();
    h.gate.closedOrders.add(ORDER);

    const result = await ensure(h);

    expect(refusalCode(result)).toBe("ORDER_NOT_OPEN");
    expect(present(result, 200).status).toBe(409);
    expect(await stored(h)).toHaveLength(0);
  });

  it("an order without lines has nothing to ship => FULFILLMENT_NOT_SHIPPABLE, nothing created", async () => {
    const h = harness();
    h.lines.seed(TENANT, ORDER, []);

    const result = await ensure(h);

    expect(refusalCode(result)).toBe("FULFILLMENT_NOT_SHIPPABLE");
    expect(await stored(h)).toHaveLength(0);
  });

  it("a lines-read failure propagates and writes nothing", async () => {
    const h = harness();
    h.lines.failWith = new Error("orders down");

    await expect(ensure(h)).rejects.toThrow("orders down");
    expect(await stored(h)).toHaveLength(0);
    expect(h.saves()).toBe(0);
  });
});

describe("EnsureCarrierTarget — ordering with a manual create (the lock + allocation)", () => {
  it("a full target created first makes a manual partial create lose OVER_FULFILLMENT", async () => {
    const h = harness();
    must(await ensure(h));

    const manual = await h.manual.execute({
      tenantId: TENANT,
      orderRef: ORDER,
      items: [{ productRef: PRODUCT_A, quantity: 1, orderItemRef: LINE_A }],
    });

    expect(refusalCode(manual)).toBe("OVER_FULFILLMENT");
    expect(await stored(h)).toHaveLength(1);
  });

  it("a manual partial created first makes the carrier call refuse CARRIER_PARTIAL_UNSUPPORTED", async () => {
    const h = harness();
    expect(
      (
        await h.manual.execute({
          tenantId: TENANT,
          orderRef: ORDER,
          items: [{ productRef: PRODUCT_A, quantity: 2, orderItemRef: LINE_A }],
        })
      ).ok,
    ).toBe(true);

    const result = await ensure(h);

    expect(refusalCode(result)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
    expect(await stored(h)).toHaveLength(1);
  });

  it("2-of-5 dispatched, then the remainder created manually: the carrier is refused, never converted", async () => {
    const h = harness();
    await seed(h, 1, "shipment_dispatched", [2, 0], { dispatchedAt: DISPATCHED });
    const remainder = await h.manual.execute({
      tenantId: TENANT,
      orderRef: ORDER,
      items: [
        { productRef: PRODUCT_A, quantity: 3, orderItemRef: LINE_A },
        { productRef: PRODUCT_B, quantity: 3, orderItemRef: LINE_B },
      ],
    });
    expect(remainder.ok).toBe(true);

    expect(refusalCode(await ensure(h))).toBe("CARRIER_PARTIAL_UNSUPPORTED");
    const after = await stored(h);
    expect(after.map((fulfilment) => fulfilment.items.map((item) => item.quantity))).toEqual([
      [2],
      [3, 3],
    ]);
  });
});

describe("EnsureCarrierTarget — bounded whole-attempt retry", () => {
  it("repeats the WHOLE attempt after a concurrency conflict and re-reads the changed state", async () => {
    const h = harness({
      saveFault: async (attempt, repo) => {
        if (attempt !== 1) return;
        // A manual partial wins while our create is mid-flight.
        const item = must(
          FulfillmentItem.create(must(ProductRef.create(PRODUCT_A)), 2, { orderItemRef: LINE_A }),
        );
        await repo.save(
          FulfillmentOrder.create(UniqueEntityId.from(fixtureId(403)), ORDER, [item]),
          TENANT,
        );
        throw new ConcurrencyError("conflict");
      },
    });

    const result = await ensure(h);

    // Attempt 1 saw nothing and would have created; attempt 2 re-read and refused.
    expect(refusalCode(result)).toBe("CARRIER_PARTIAL_UNSUPPORTED");
    expect(h.events.filter((event) => event === "scope")).toHaveLength(2);
    expect(await stored(h)).toHaveLength(1);
  });

  it("result-channel refusals are returned, never retried", async () => {
    const h = harness();
    await seed(h, 1, "created", [2, 0]);

    await ensure(h);

    expect(h.events.filter((event) => event === "scope")).toHaveLength(1);
  });
});
