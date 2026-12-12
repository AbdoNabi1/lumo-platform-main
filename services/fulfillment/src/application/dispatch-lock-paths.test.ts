import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { ConcurrencyError } from "@platform/utils";
import { FulfillmentRefusalError } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { CarrierReference, TrackingNumber } from "../domain/value-objects/fulfillment-refs";
import { InMemoryProcessedCarrierWebhookStore } from "../infrastructure/in-memory-port-adapters";
import {
  JournalledUnitOfWork,
  MapperBackedFulfillmentOrders,
  RecordingOrderStockGate,
} from "../testing/mapper-backed-store";
import { AttachCarrierShipment, MirrorShipmentStatus } from "./carrier-fulfillment.use-cases";
import { AdvanceFulfillment } from "./fulfillment-lifecycle.use-cases";
import { lockedFindById } from "./order-stock-lock";
import type { NotificationPort, OrdersPort } from "./ports";
import { RecordCarrierWebhook } from "./record-carrier-webhook.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ORDER = "00000000-0000-4000-8000-000000000001";
const FO = "00000000-0000-4000-8000-0000000000f1";
const T_SEED = new Date("2026-12-13T09:00:00.000Z");
const T_NOW = new Date("2026-12-13T10:00:00.000Z");

function must<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("invalid fixture");
  return result.value;
}

/** Seeds a fulfilment walked to `status` through real domain methods; its events are discarded. */
function seeded(
  status:
    | "created"
    | "picking_started"
    | "packing_completed"
    | "tracking_assigned"
    | "shipment_dispatched"
    | "in_transit",
  options: { stampLegacy?: boolean } = {},
): FulfillmentOrder {
  const item = must(FulfillmentItem.create(must(ProductRef.create("product-1")), 1));
  const order = FulfillmentOrder.create(UniqueEntityId.from(FO), ORDER, [item]);
  const walk = [
    "reservation_requested",
    "confirmed",
    "picking_started",
    "picking_completed",
    "packing_started",
    "packing_completed",
  ] as const;
  const stop = status === "created" ? -1 : status === "picking_started" ? 2 : 5;
  for (const [index, step] of walk.entries()) {
    if (index <= stop) order.transition(step, `seed-${index}`, T_SEED);
  }
  if (
    status === "tracking_assigned" ||
    status === "shipment_dispatched" ||
    status === "in_transit"
  ) {
    order.createShipment(must(CarrierReference.create("bosta", "del-1")), "seed-s", T_SEED);
    order.assignTracking(must(TrackingNumber.create("T-1")), "seed-t", T_SEED);
  }
  if (status === "shipment_dispatched" || status === "in_transit") {
    order.transition("shipment_dispatched", "seed-d", T_SEED);
  }
  // A row old code dispatched is persisted with NO marker: rebuild it without one (reconstitution
  // never stamps), then any later transition must keep it marker-less.
  const result =
    options.stampLegacy === true
      ? FulfillmentOrder.reconstitute(order.id, order.orderRef, order.items, order.status, 0, {
          ...(order.carrierReference === undefined
            ? {}
            : { carrierReference: order.carrierReference }),
          ...(order.trackingNumber === undefined ? {} : { trackingNumber: order.trackingNumber }),
        })
      : order;
  if (status === "in_transit") result.transition("in_transit", "seed-i", T_SEED);
  result.pullDomainEvents();
  return result;
}

function harness(status: Parameters<typeof seeded>[0], options: { stampLegacy?: boolean } = {}) {
  const trace: string[] = [];
  const store = new MapperBackedFulfillmentOrders(trace);
  const gate = new RecordingOrderStockGate(trace);
  const uow = new JournalledUnitOfWork(store, trace);
  const reports: string[] = [];
  const mails: unknown[][] = [];
  const ordersPort: OrdersPort = {
    reportFulfillmentOutcome: (_ref, outcome) => {
      trace.push("report");
      reports.push(outcome);
      return Promise.resolve();
    },
  };
  let mailFails = false;
  const notifications: NotificationPort = {
    notify: (...args) => {
      trace.push("notify");
      mails.push(args);
      return mailFails ? Promise.reject(new Error("mail down")) : Promise.resolve();
    },
  };
  let counter = 0;
  const idGenerator: IdGenerator = { generate: () => `evt-${(counter += 1)}` };
  const clock: Clock = { now: () => T_NOW };
  const deps = {
    fulfillmentOrders: store,
    unitOfWork: uow,
    idGenerator,
    clock,
    ordersPort,
    notifications,
    orderStockGate: gate,
  };
  const order = seeded(status, options);
  store.seed(order, TENANT);
  // `seed` stored version = aggregate.version + 1; trace noise from seeding is not part of any test.
  trace.length = 0;
  return {
    store,
    gate,
    uow,
    trace,
    reports,
    mails,
    deps,
    advance: new AdvanceFulfillment(deps),
    webhook: new RecordCarrierWebhook({
      fulfillmentOrders: store,
      unitOfWork: uow,
      idGenerator,
      clock,
      processedCarrierWebhooks: new InMemoryProcessedCarrierWebhookStore(),
      orderStockGate: gate,
    }),
    mirror: new MirrorShipmentStatus(deps),
    attach: new AttachCarrierShipment(deps),
    failMail: () => {
      mailFails = true;
    },
    reload: () => store.reload(FO, TENANT),
  };
}

const IDS = { tenantId: TENANT, fulfillmentOrderId: FO };

describe("lockedFindById — scope → peek → lock → re-read", () => {
  it("scopes the transaction BEFORE the first read, locks the PERSISTED order, then re-reads", async () => {
    const h = harness("tracking_assigned");

    const found = await lockedFindById(h.deps, "tx", FO, TENANT);

    expect(h.trace).toEqual(["scope", "read", "lock", "read"]);
    expect(h.gate.lockCalls).toEqual([{ orderRef: ORDER, tenantId: TENANT }]);
    expect(found.order?.id.toString()).toBe(FO);
    expect(found.lock).toEqual({ exists: true, open: true });
  });

  it("stops after the peek for an unknown fulfilment: nothing to lock", async () => {
    const h = harness("tracking_assigned");

    const found = await lockedFindById(
      h.deps,
      "tx",
      "00000000-0000-4000-8000-0000000000ff",
      TENANT,
    );

    expect(h.trace).toEqual(["scope", "read"]);
    expect(found).toEqual({ order: null, lock: null });
  });

  it("reports the lock's openness (cancelled/closed order, missing order)", async () => {
    const closed = harness("tracking_assigned");
    closed.gate.closedOrders.add(ORDER);
    const missing = harness("tracking_assigned");
    missing.gate.missingOrders.add(ORDER);

    expect((await lockedFindById(closed.deps, "tx", FO, TENANT)).lock).toEqual({
      exists: true,
      open: false,
    });
    expect((await lockedFindById(missing.deps, "tx", FO, TENANT)).lock).toEqual({
      exists: false,
      open: true,
    });
  });
});

describe("AdvanceFulfillment — the dispatch path takes the Orders lock", () => {
  it("scope → peek → lock → re-read → save → commit, then the mail AFTER commit", async () => {
    const h = harness("tracking_assigned");

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(true);
    expect(h.trace).toEqual([
      "tx:begin",
      "scope",
      "read",
      "lock",
      "read",
      "save",
      "tx:commit",
      "report",
      "notify",
    ]);
    const after = h.reload();
    expect(after?.status.value).toBe("shipment_dispatched");
    expect(after?.dispatchedAt).toEqual(T_NOW);
    expect(h.store.outbox).toEqual([`${FO}:shipment_dispatched`]);
  });

  it("never locks (or scopes) for a transition that cannot dispatch", async () => {
    const h = harness("created");

    await h.advance.execute({ ...IDS, toStatus: "reservation_requested" });

    expect(h.trace).not.toContain("lock");
    expect(h.trace).not.toContain("scope");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
  });

  it("an illegal dispatch (created → shipment_dispatched) saves, stamps and notifies nothing", async () => {
    const h = harness("created");

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(false);
    expect(h.trace).not.toContain("save");
    expect(h.trace).not.toContain("notify");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
    expect(h.store.outbox).toEqual([]);
  });

  it("a repeated dispatch is refused: no second event, no second mail, marker untouched", async () => {
    const h = harness("tracking_assigned");
    await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    const again = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(again.ok).toBe(false);
    expect(h.store.outbox).toEqual([`${FO}:shipment_dispatched`]);
    expect(h.mails).toHaveLength(1);
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
  });

  it("an unknown fulfilment is a not-found after the peek, with no lock", async () => {
    const h = harness("tracking_assigned");

    const result = await h.advance.execute({
      tenantId: TENANT,
      fulfillmentOrderId: "00000000-0000-4000-8000-0000000000ff",
      toStatus: "shipment_dispatched",
    });

    expect(result.ok).toBe(false);
    expect(h.trace).not.toContain("lock");
  });

  it("a failed save rolls status, marker and outbox back together and sends no mail", async () => {
    const h = harness("tracking_assigned");
    h.store.failNextSaveAfterWrite = new Error("db down after write");

    await expect(h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" })).rejects.toThrow(
      "db down after write",
    );

    const after = h.reload();
    expect(after?.status.value).toBe("tracking_assigned");
    expect(after?.dispatchedAt).toBeUndefined();
    expect(h.store.outbox).toEqual([]);
    expect(h.trace).toContain("tx:rollback");
    expect(h.trace).not.toContain("report");
    expect(h.trace).not.toContain("notify");
    expect(h.mails).toHaveLength(0);
  });

  it("a mail failure never fails the dispatch (best-effort), the state is already committed", async () => {
    const h = harness("tracking_assigned");
    h.failMail();

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(true);
    expect(h.reload()?.status.value).toBe("shipment_dispatched");
  });
});

describe("lock timeout / deadlock / write conflict — whole-attempt retry on a fresh transaction", () => {
  const lockTimeout = Object.assign(new Error("canceling statement due to lock timeout"), {
    code: "55P03",
  });

  it("retries a lock timeout, succeeds on the second transaction and mails exactly once", async () => {
    const h = harness("tracking_assigned");
    h.gate.lockFailures = [lockTimeout];

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(true);
    expect(h.uow.attempts).toBe(2);
    expect(h.trace.filter((entry) => entry === "tx:rollback")).toHaveLength(1);
    expect(h.trace.filter((entry) => entry === "scope")).toHaveLength(2);
    expect(h.mails).toHaveLength(1);
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
  });

  it("retries the wrapped shapes Prisma produces: P2034, a deadlock message, a nested cause", async () => {
    for (const failure of [
      Object.assign(new Error("Transaction failed due to a write conflict"), { code: "P2034" }),
      new Error("ERROR: deadlock detected"),
      new Error("wrapper", { cause: Object.assign(new Error("x"), { meta: { code: "55P03" } }) }),
    ]) {
      const h = harness("tracking_assigned");
      h.gate.lockFailures = [failure];

      const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

      expect(result.ok).toBe(true);
      expect(h.uow.attempts).toBe(2);
    }
  });

  it("does not retry a non-retryable error: one attempt, nothing saved, no mail", async () => {
    const h = harness("tracking_assigned");
    h.gate.lockFailures = [new Error("permission denied")];

    await expect(h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" })).rejects.toThrow(
      "permission denied",
    );

    expect(h.uow.attempts).toBe(1);
    expect(h.trace).not.toContain("save");
    expect(h.mails).toHaveLength(0);
    expect(h.reload()?.status.value).toBe("tracking_assigned");
  });

  it("gives up after five lock timeouts and leaves the fulfilment untouched", async () => {
    const h = harness("tracking_assigned");
    h.gate.lockFailures = [lockTimeout, lockTimeout, lockTimeout, lockTimeout, lockTimeout];

    await expect(h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" })).rejects.toThrow(
      "lock timeout",
    );

    expect(h.uow.attempts).toBe(5);
    expect(h.reload()?.status.value).toBe("tracking_assigned");
    expect(h.mails).toHaveLength(0);
  });

  it("retries an optimistic-lock conflict on save the same way", async () => {
    const h = harness("tracking_assigned");
    h.store.failSaves = { remaining: 1, error: new ConcurrencyError("stale") };

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(true);
    expect(h.uow.attempts).toBe(2);
    expect(h.mails).toHaveLength(1);
  });
});

describe("RecordCarrierWebhook — a dispatching observation takes the lock; the others do not", () => {
  const event = (eventId: string, kind: string) => ({
    ...IDS,
    carrier: "bosta",
    eventId,
    kind,
  });

  it("locks before its eligibility read and stamps the marker on a `dispatched` webhook", async () => {
    const h = harness("tracking_assigned");

    const result = await h.webhook.execute(event("e-1", "dispatched"));

    expect(result.ok).toBe(true);
    expect(h.trace.slice(0, 5)).toEqual(["tx:begin", "scope", "read", "lock", "read"]);
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
    expect(h.store.outbox).toEqual([`${FO}:shipment_dispatched`]);
  });

  it("does not lock for in_transit / delivered / unknown kinds", async () => {
    const h = harness("shipment_dispatched");

    await h.webhook.execute(event("e-1", "in_transit"));
    await h.webhook.execute(event("e-2", "something_unmapped"));

    expect(h.trace).not.toContain("lock");
    expect(h.trace).not.toContain("scope");
  });

  it("a carrier observation is NOT blocked by a cancelled/closed or missing order (goods already shipped)", async () => {
    const closed = harness("tracking_assigned");
    closed.gate.closedOrders.add(ORDER);
    const missing = harness("tracking_assigned");
    missing.gate.missingOrders.add(ORDER);

    expect((await closed.webhook.execute(event("e-1", "dispatched"))).ok).toBe(true);
    expect((await missing.webhook.execute(event("e-1", "dispatched"))).ok).toBe(true);
    expect(closed.reload()?.dispatchedAt).toEqual(T_NOW);
    expect(missing.reload()?.dispatchedAt).toEqual(T_NOW);
  });

  it("a replayed webhook event does not stamp or emit twice", async () => {
    const h = harness("tracking_assigned");
    await h.webhook.execute(event("e-1", "dispatched"));

    const replay = await h.webhook.execute(event("e-1", "dispatched"));

    expect(replay.ok && replay.value.duplicate).toBe(true);
    expect(h.store.outbox).toEqual([`${FO}:shipment_dispatched`]);
  });

  it("retries a lock timeout on a fresh transaction", async () => {
    const h = harness("tracking_assigned");
    h.gate.lockFailures = [Object.assign(new Error("lock timeout"), { code: "55P03" })];

    const result = await h.webhook.execute(event("e-1", "dispatched"));

    expect(result.ok).toBe(true);
    expect(h.uow.attempts).toBe(2);
  });
});

describe("MirrorShipmentStatus — the carrier walk may cross shipment_dispatched", () => {
  const mirror = (shipmentStatus: string) => ({ ...IDS, shipmentStatus, trackingNumber: "T-1" });

  it("locks and stamps the marker when the carrier accepts the parcel", async () => {
    const h = harness("tracking_assigned");

    const result = await h.mirror.execute(mirror("carrier_accepted"));

    expect(result.ok).toBe(true);
    expect(h.trace.slice(0, 5)).toEqual(["tx:begin", "scope", "read", "lock", "read"]);
    expect(h.reload()?.status.value).toBe("shipment_dispatched");
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
    // The mail goes out after the commit, not inside the locked transaction.
    expect(h.trace.indexOf("tx:commit")).toBeLessThan(h.trace.indexOf("notify"));
  });

  it.each(["in_transit", "out_for_delivery", "delivered"])(
    "walking THROUGH dispatch to %s stamps the marker once and emits every step",
    async (target) => {
      const h = harness("tracking_assigned");

      await h.mirror.execute(mirror(target));

      const after = h.reload();
      expect(after?.dispatchedAt).toEqual(T_NOW);
      expect(h.store.outbox[0]).toBe(`${FO}:shipment_dispatched`);
      expect(h.store.outbox.length).toBeGreaterThanOrEqual(2);
      expect(h.gate.lockCalls).toHaveLength(1);
    },
  );

  it("never locks for a status that is not a walk target (cancelled, label-only, unknown)", async () => {
    const h = harness("tracking_assigned");

    await h.mirror.execute(mirror("cancelled"));
    await h.mirror.execute(mirror("label_created"));
    await h.mirror.execute(mirror("something_new"));

    expect(h.trace).not.toContain("lock");
    expect(h.trace).not.toContain("scope");
  });

  it("a legacy row old code left in_transit (no marker) stays marker-less through later mirroring", async () => {
    const h = harness("in_transit", { stampLegacy: true });
    await h.mirror.execute(mirror("delivered"));

    const after = h.reload();
    expect(after?.status.value).toBe("delivered");
    expect(after?.dispatchedAt).toBeUndefined();
  });

  it("a carrier mirror is exempt from the order-open check (cancelled order's parcel still dispatches)", async () => {
    const h = harness("tracking_assigned");
    h.gate.closedOrders.add(ORDER);

    await h.mirror.execute(mirror("carrier_accepted"));

    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
  });

  it("attaching a label does not lock (it cannot dispatch)", async () => {
    const h = harness("packing_completed");

    await h.attach.execute({
      ...IDS,
      carrier: "bosta",
      carrierShipmentId: "del-9",
      trackingNumber: "T-9",
    });

    expect(h.trace).not.toContain("lock");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
  });
});

describe("the marker never moves on later observations", () => {
  it("a webhook in_transit after a stamped dispatch leaves dispatchedAt as first stamped", async () => {
    const h = harness("tracking_assigned");
    await h.webhook.execute({ ...IDS, carrier: "bosta", eventId: "e-1", kind: "dispatched" });

    await h.webhook.execute({ ...IDS, carrier: "bosta", eventId: "e-2", kind: "in_transit" });

    expect(h.reload()?.status.value).toBe("in_transit");
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
  });

  it("a legacy dispatched row replayed through a webhook is not stamped", async () => {
    const h = harness("shipment_dispatched", { stampLegacy: true });

    await h.webhook.execute({ ...IDS, carrier: "bosta", eventId: "e-1", kind: "in_transit" });

    expect(h.reload()?.status.value).toBe("in_transit");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
  });
});

describe("backstops for the manual hand-off edge and the carrier-managed states (C7 #2/#3)", () => {
  const refusal = (result: { ok: boolean; error?: unknown }) =>
    !result.ok && result.error instanceof FulfillmentRefusalError ? result.error : null;

  it("the generic advance refuses packing_completed → shipment_dispatched: mark-shipped is the entry", async () => {
    const h = harness("packing_completed");

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(refusal(result)?.refusalCode).toBe("FULFILLMENT_NOT_SHIPPABLE");
    expect(refusal(result)?.message).toContain("Use mark-shipped");
    expect(h.reload()?.status.value).toBe("packing_completed");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
    expect(h.store.outbox).toEqual([]);
    expect(h.mails).toHaveLength(0);
  });

  it.each(["shipment_created", "tracking_assigned"] as const)(
    "the generic advance refuses a status change to %s (a label comes from the carrier attach)",
    async (target) => {
      const packed = harness("packing_completed");
      const fresh = harness("created");
      const labelled = harness("tracking_assigned");

      for (const h of [packed, fresh, labelled]) {
        const result = await h.advance.execute({ ...IDS, toStatus: target });
        expect(refusal(result)?.refusalCode).toBe("FULFILLMENT_NOT_SHIPPABLE");
        expect(h.store.outbox).toEqual([]);
      }
      expect(packed.reload()?.status.value).toBe("packing_completed");
    },
  );

  it("the generic advance still performs every other table transition", async () => {
    const h = harness("created");

    const result = await h.advance.execute({ ...IDS, toStatus: "reservation_requested" });

    expect(result.ok).toBe(true);
    expect(h.reload()?.status.value).toBe("reservation_requested");
  });

  it("a carrier `dispatched` webhook for a fulfilment with no label is refused, not dispatched label-less", async () => {
    const h = harness("packing_completed");

    const result = await h.webhook.execute({
      ...IDS,
      carrier: "bosta",
      eventId: "e-1",
      kind: "dispatched",
    });

    expect(refusal(result)?.refusalCode).toBe("FULFILLMENT_NOT_SHIPPABLE");
    expect(refusal(result)?.message).toContain("No shipment exists");
    expect(h.reload()?.status.value).toBe("packing_completed");
    expect(h.reload()?.attempts).toHaveLength(0);
    expect(h.store.outbox).toEqual([]);
  });

  it("a carrier scan for a packed, label-less order stays a no-op (the manual edge is not a carrier step)", async () => {
    const h = harness("packing_completed");

    for (const shipmentStatus of ["carrier_accepted", "in_transit", "delivered"]) {
      const result = await h.mirror.execute({ ...IDS, shipmentStatus });
      expect(result.ok && result.value.changed).toBe(false);
    }

    expect(h.reload()?.status.value).toBe("packing_completed");
    expect(h.reload()?.dispatchedAt).toBeUndefined();
  });

  it("carrier-managed dispatch is unchanged: tracking_assigned → shipment_dispatched still works through advance", async () => {
    const h = harness("tracking_assigned");

    const result = await h.advance.execute({ ...IDS, toStatus: "shipment_dispatched" });

    expect(result.ok).toBe(true);
    expect(h.reload()?.dispatchedAt).toEqual(T_NOW);
  });
});
