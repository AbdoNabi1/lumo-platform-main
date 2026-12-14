import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { ConcurrencyError } from "@platform/utils";
import { FulfillmentRefusalError } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { CarrierReference, TrackingNumber } from "../domain/value-objects/fulfillment-refs";
import {
  FulfillmentStatus,
  type FulfillmentStatusValue,
} from "../domain/value-objects/fulfillment-status";
import {
  JournalledUnitOfWork,
  MapperBackedFulfillmentOrders,
  RecordingOrderStockGate,
} from "../testing/mapper-backed-store";
import { AttachCarrierShipment } from "./carrier-fulfillment.use-cases";
import { MarkFulfillmentShipped } from "./mark-fulfillment-shipped.use-case";
import type { NotificationPort, OrdersPort } from "./ports";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000b2";
const ORDER = "00000000-0000-4000-8000-000000000001";
const FO = "00000000-0000-4000-8000-0000000000f1";
const NOW = new Date("2026-12-13T10:00:00.000Z");

function must<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("fixture");
  return result.value;
}

type Extra = {
  carrier?: boolean;
  tracking?: boolean;
  dispatchedAt?: Date;
  deliveredAt?: Date;
};

/** A fulfilment persisted at exactly `status` (reconstituted, so no events and no marker unless given). */
function at(status: FulfillmentStatusValue, extra: Extra = {}): FulfillmentOrder {
  const item = must(FulfillmentItem.create(must(ProductRef.create("product-1")), 2));
  return FulfillmentOrder.reconstitute(
    UniqueEntityId.from(FO),
    ORDER,
    [item],
    FulfillmentStatus.from(status),
    0,
    {
      ...(extra.carrier === true
        ? { carrierReference: must(CarrierReference.create("bosta", "del-1")) }
        : {}),
      ...(extra.tracking === true ? { trackingNumber: must(TrackingNumber.create("T-1")) } : {}),
      ...(extra.dispatchedAt === undefined ? {} : { dispatchedAt: extra.dispatchedAt }),
      ...(extra.deliveredAt === undefined ? {} : { deliveredAt: extra.deliveredAt }),
    },
  );
}

function harness(status: FulfillmentStatusValue = "packing_completed", extra: Extra = {}) {
  const trace: string[] = [];
  const store = new MapperBackedFulfillmentOrders(trace);
  const gate = new RecordingOrderStockGate(trace);
  const uow = new JournalledUnitOfWork(store, trace);
  const mails: unknown[][] = [];
  const ordersPort: OrdersPort = {
    reportFulfillmentOutcome: () => {
      trace.push("report");
      return Promise.resolve();
    },
  };
  const notifications: NotificationPort = {
    notify: (...args) => {
      trace.push("notify");
      mails.push(args);
      return Promise.resolve();
    },
  };
  let counter = 0;
  const idGenerator: IdGenerator = { generate: () => `evt-${(counter += 1)}` };
  const clock: Clock = { now: () => NOW };
  const deps = {
    fulfillmentOrders: store,
    unitOfWork: uow,
    idGenerator,
    clock,
    ordersPort,
    notifications,
    orderStockGate: gate,
  };
  store.seed(at(status, extra), TENANT);
  trace.length = 0;
  return {
    store,
    gate,
    uow,
    trace,
    mails,
    deps,
    mark: new MarkFulfillmentShipped(deps),
    attach: new AttachCarrierShipment(deps),
    reload: () => store.reload(FO, TENANT),
  };
}

const IDS = { tenantId: TENANT, fulfillmentOrderId: FO };

function refusalCode(result: { ok: boolean; error?: unknown }): string | undefined {
  return !result.ok && result.error instanceof FulfillmentRefusalError
    ? result.error.refusalCode
    : undefined;
}

const START_STEPS: readonly (readonly [FulfillmentStatusValue, number])[] = [
  ["created", 7],
  ["reservation_requested", 6],
  ["confirmed", 5],
  ["picking_started", 4],
  ["picking_completed", 3],
  ["packing_started", 2],
  ["packing_completed", 1],
];

describe("MarkFulfillmentShipped — the honest manual hand-off", () => {
  it.each(START_STEPS)(
    "from %s dispatches, emitting %i validated step event(s), with no carrier call",
    async (status, steps) => {
      const h = harness(status);

      const result = await h.mark.execute({ ...IDS });

      expect(result).toEqual({
        ok: true,
        value: { fulfillmentOrderId: FO, status: "shipment_dispatched" },
      });
      const after = h.reload();
      expect(after?.status.value).toBe("shipment_dispatched");
      expect(after?.dispatchedAt).toEqual(NOW);
      expect(after?.attempts).toHaveLength(0);
      expect(after?.carrierReference).toBeUndefined();
      expect(h.store.outbox).toHaveLength(steps);
      expect(h.store.outbox.at(-1)).toBe(`${FO}:shipment_dispatched`);
    },
  );

  it("runs scope → peek → lock → re-read → save → commit and sends the mail only AFTER the commit", async () => {
    const h = harness();

    await h.mark.execute({ ...IDS });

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
    expect(h.gate.lockCalls).toEqual([{ orderRef: ORDER, tenantId: TENANT }]);
  });

  it("notifies exactly once, as shipment_dispatched, with only the merchant's own details", async () => {
    const h = harness();

    await h.mark.execute({ ...IDS, carrierName: "Local Courier", trackingNumber: "TRK-1" });

    expect(h.mails).toHaveLength(1);
    expect(h.mails[0]?.[1]).toBe("shipment_dispatched");
    expect(h.mails[0]?.[3]).toMatchObject({ fulfillmentOrderId: FO, trackingNumber: "TRK-1" });
  });

  it("carries the merchant's carrier name and link into the mail detail, never a synthesized one", async () => {
    const h = harness();

    await h.mark.execute({
      ...IDS,
      carrierName: "Local Courier",
      trackingNumber: "TRK-1",
      trackingUrl: "https://track.example/TRK-1",
    });

    expect(h.mails[0]?.[3]).toEqual({
      fulfillmentOrderId: FO,
      items: [{ productRef: "product-1", quantity: 2 }],
      trackingNumber: "TRK-1",
      carrier: "Local Courier",
      trackingUrl: "https://track.example/TRK-1",
    });
  });

  it("the mail detail carries THIS fulfilment's own items with their order-line refs, never the order's", async () => {
    const h = harness();
    const partial = must(
      FulfillmentItem.create(must(ProductRef.create("product-7")), 3, {
        orderItemRef: "oi-7",
        variantRef: "v-7",
      }),
    );
    h.store.seed(
      FulfillmentOrder.reconstitute(
        UniqueEntityId.from(FO),
        ORDER,
        [partial],
        FulfillmentStatus.from("packing_completed"),
        0,
        {},
      ),
      TENANT,
    );

    await h.mark.execute(IDS);

    expect(h.mails[0]?.[3]).toEqual({
      fulfillmentOrderId: FO,
      items: [{ productRef: "product-7", quantity: 3, orderItemRef: "oi-7", variantRef: "v-7" }],
    });
  });

  it("a hand-off with nothing typed mails with the fulfilment id and its own items only", async () => {
    const h = harness();

    await h.mark.execute(IDS);

    expect(h.mails[0]?.[3]).toEqual({
      fulfillmentOrderId: FO,
      items: [{ productRef: "product-1", quantity: 2 }],
    });
  });

  it.each([
    ["carrier only", { carrierName: "Local Courier" }],
    ["number only", { trackingNumber: "TRK-1" }],
    ["URL only", { trackingUrl: "https://track.example/1" }],
    ["all empty", {}],
    ["blank strings", { carrierName: " ", trackingNumber: "", trackingUrl: "  " }],
  ])("stores %s independently and it survives a reload", async (_name, input) => {
    const h = harness();

    const result = await h.mark.execute({ ...IDS, ...input });

    expect(result.ok).toBe(true);
    const after = h.reload();
    const gave = (value: string | undefined) => (value?.trim() ? value.trim() : undefined);
    expect(after?.manualCarrierName).toBe(gave((input as { carrierName?: string }).carrierName));
    expect(after?.trackingNumber?.value).toBe(
      gave((input as { trackingNumber?: string }).trackingNumber),
    );
    expect(after?.trackingUrl).toBe(gave((input as { trackingUrl?: string }).trackingUrl));
    expect(after?.carrierReference).toBeUndefined();
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "ftp://f.example/1", "no-scheme.example"])(
    "a %s link is a 422 field error BEFORE any read or write",
    async (url) => {
      const h = harness();

      const result = await h.mark.execute({ ...IDS, trackingUrl: url });

      expect(!result.ok && result.error.code).toBe("VALIDATION");
      expect(!result.ok && "fields" in result.error && result.error.fields).toEqual([
        { field: "trackingUrl", message: "must be an http or https link" },
      ]);
      expect(h.trace).toEqual([]);
      expect(h.reload()?.status.value).toBe("packing_completed");
      expect(h.mails).toHaveLength(0);
    },
  );

  it("an over-long carrier name or tracking number is a 422 and nothing is read", async () => {
    const h = harness();

    const result = await h.mark.execute({
      ...IDS,
      carrierName: "c".repeat(101),
      trackingNumber: "n".repeat(101),
    });

    expect(!result.ok && result.error.code).toBe("VALIDATION");
    expect(h.trace).toEqual([]);
  });
});

describe("MarkFulfillmentShipped — the refusal matrix", () => {
  const DISPATCHED = new Date("2026-12-12T10:00:00.000Z");
  const MATRIX: readonly (readonly [string, FulfillmentStatusValue, Extra, string | null])[] = [
    ["created", "created", {}, null],
    ["reservation_requested", "reservation_requested", {}, null],
    ["confirmed", "confirmed", {}, null],
    ["picking_started", "picking_started", {}, null],
    ["picking_completed", "picking_completed", {}, null],
    ["packing_started", "packing_started", {}, null],
    ["packing_completed", "packing_completed", {}, null],
    ["shipment_created", "shipment_created", { carrier: true }, "CARRIER_MANAGED"],
    [
      "tracking_assigned",
      "tracking_assigned",
      { carrier: true, tracking: true },
      "CARRIER_MANAGED",
    ],
    ["shipment_dispatched", "shipment_dispatched", { dispatchedAt: DISPATCHED }, "ALREADY_SHIPPED"],
    ["in_transit", "in_transit", {}, "ALREADY_SHIPPED"],
    ["out_for_delivery", "out_for_delivery", {}, "ALREADY_SHIPPED"],
    ["delivered", "delivered", { deliveredAt: DISPATCHED }, "ALREADY_SHIPPED"],
    ["delivery_failed", "delivery_failed", {}, "ALREADY_SHIPPED"],
    ["returned", "returned", {}, "ALREADY_SHIPPED"],
    ["closed after a dispatch", "closed", { dispatchedAt: DISPATCHED }, "ALREADY_SHIPPED"],
    ["closed after a delivery", "closed", { deliveredAt: DISPATCHED }, "ALREADY_SHIPPED"],
    ["closed with a tracking number", "closed", { tracking: true }, "ALREADY_SHIPPED"],
    ["closed, never shipped", "closed", {}, "FULFILLMENT_NOT_SHIPPABLE"],
    ["cancelled", "cancelled", {}, "FULFILLMENT_NOT_SHIPPABLE"],
    ["failed", "failed", {}, "FULFILLMENT_NOT_SHIPPABLE"],
  ];

  it.each(MATRIX)("%s → %s", async (_label, status, extra, expected) => {
    const h = harness(status, extra);

    const result = await h.mark.execute({ ...IDS });

    expect(result.ok).toBe(expected === null);
    expect(refusalCode(result)).toBe(expected ?? undefined);
    if (expected !== null) {
      expect(h.trace).not.toContain("save");
      expect(h.mails).toHaveLength(0);
      expect(h.store.outbox).toEqual([]);
      expect(h.reload()?.status.value).toBe(status);
    }
  });

  it("covers all 18 statuses", () => {
    const covered = new Set(MATRIX.map((row) => row[1]));
    expect(covered.size).toBe(18);
  });

  it("a refusal envelope is flat: code, `<CODE>: <text>`, not retryable", async () => {
    const h = harness("in_transit");

    const result = await h.mark.execute({ ...IDS });

    expect(!result.ok && result.error).toMatchObject({
      code: "ALREADY_SHIPPED",
      retryable: false,
    });
    expect(!result.ok && result.error.message).toMatch(/^ALREADY_SHIPPED: /);
  });

  it("an unknown id and another tenant's id are the same 404, with no lock taken", async () => {
    const h = harness();

    const unknown = await h.mark.execute({
      tenantId: TENANT,
      fulfillmentOrderId: "00000000-0000-4000-8000-0000000000ff",
    });
    const foreign = await h.mark.execute({ tenantId: OTHER_TENANT, fulfillmentOrderId: FO });

    expect(!unknown.ok && unknown.error.code).toBe("NOT_FOUND");
    expect(!foreign.ok && foreign.error.code).toBe("NOT_FOUND");
    expect(h.gate.lockCalls).toEqual([]);
    expect(h.reload()?.status.value).toBe("packing_completed");
  });

  it("a replay is ALREADY_SHIPPED: no second event, no second mail", async () => {
    const h = harness();
    await h.mark.execute({ ...IDS });

    const again = await h.mark.execute({ ...IDS });

    expect(refusalCode(again)).toBe("ALREADY_SHIPPED");
    expect(h.store.outbox).toHaveLength(1);
    expect(h.mails).toHaveLength(1);
  });
});

describe("MarkFulfillmentShipped — the order under the lock", () => {
  it("a cancelled or closed order is ORDER_NOT_OPEN, read under the lock, before any eligibility", async () => {
    const h = harness();
    h.gate.closedOrders.add(ORDER);

    const result = await h.mark.execute({ ...IDS });

    expect(refusalCode(result)).toBe("ORDER_NOT_OPEN");
    expect(h.trace).toEqual(["tx:begin", "scope", "read", "lock", "read", "tx:commit"]);
    expect(h.reload()?.status.value).toBe("packing_completed");
    expect(h.mails).toHaveLength(0);
  });

  it("an order that does not exist (or a non-UUID reference) is ORDER_NOT_OPEN too", async () => {
    const h = harness();
    h.gate.missingOrders.add(ORDER);

    expect(refusalCode(await h.mark.execute({ ...IDS }))).toBe("ORDER_NOT_OPEN");
  });

  it("the order check outranks the status check (a shipped fulfilment of a cancelled order)", async () => {
    const h = harness("in_transit");
    h.gate.closedOrders.add(ORDER);

    expect(refusalCode(await h.mark.execute({ ...IDS }))).toBe("ORDER_NOT_OPEN");
  });

  it("re-reads under the lock: a carrier attach that committed while we waited is never overwritten", async () => {
    const h = harness("packing_completed");
    // The attach wins the race: it commits while the dispatch is waiting for the order lock.
    const originalLock = h.gate.lock.bind(h.gate);
    h.gate.lock = async (orderRef: string, tenantId: string) => {
      const state = await originalLock(orderRef, tenantId);
      await h.attach.execute({
        ...IDS,
        carrier: "bosta",
        carrierShipmentId: "del-9",
        trackingNumber: "T-9",
      });
      return state;
    };

    const result = await h.mark.execute({ ...IDS });

    expect(refusalCode(result)).toBe("CARRIER_MANAGED");
    const after = h.reload();
    expect(after?.status.value).toBe("tracking_assigned");
    expect(after?.carrierReference?.carrierShipmentId).toBe("del-9");
    expect(after?.trackingNumber?.value).toBe("T-9");
    expect(after?.dispatchedAt).toBeUndefined();
  });

  it("when the manual hand-off wins, a later carrier attach cannot overwrite it", async () => {
    const h = harness("packing_completed");
    await h.mark.execute({ ...IDS, carrierName: "Local Courier" });

    const attached = await h.attach.execute({
      ...IDS,
      carrier: "bosta",
      carrierShipmentId: "del-9",
      trackingNumber: "T-9",
    });

    expect(attached.ok).toBe(false);
    const after = h.reload();
    expect(after?.carrierReference).toBeUndefined();
    expect(after?.manualCarrierName).toBe("Local Courier");
  });
});

describe("MarkFulfillmentShipped — failure, retry and the mail", () => {
  it("a failed save rolls status, marker, metadata and outbox back together and sends no mail", async () => {
    const h = harness();
    h.store.failNextSaveAfterWrite = new Error("db down after write");

    await expect(h.mark.execute({ ...IDS, carrierName: "Local Courier" })).rejects.toThrow(
      "db down after write",
    );

    const after = h.reload();
    expect(after?.status.value).toBe("packing_completed");
    expect(after?.dispatchedAt).toBeUndefined();
    expect(after?.manualCarrierName).toBeUndefined();
    expect(h.store.outbox).toEqual([]);
    expect(h.mails).toHaveLength(0);
    expect(h.trace).not.toContain("notify");
  });

  it("retries a lock timeout on a fresh transaction and mails exactly once", async () => {
    const h = harness();
    h.gate.lockFailures = [Object.assign(new Error("lock timeout"), { code: "55P03" })];

    const result = await h.mark.execute({ ...IDS });

    expect(result.ok).toBe(true);
    expect(h.uow.attempts).toBe(2);
    expect(h.mails).toHaveLength(1);
    expect(h.store.outbox).toHaveLength(1);
  });

  it("retries an optimistic-lock conflict", async () => {
    const h = harness();
    h.store.failSaves = { remaining: 1, error: new ConcurrencyError("stale") };

    const result = await h.mark.execute({ ...IDS });

    expect(result.ok).toBe(true);
    expect(h.uow.attempts).toBe(2);
    expect(h.mails).toHaveLength(1);
  });

  it("does not retry a non-retryable lock failure", async () => {
    const h = harness();
    h.gate.lockFailures = [new Error("permission denied")];

    await expect(h.mark.execute({ ...IDS })).rejects.toThrow("permission denied");

    expect(h.uow.attempts).toBe(1);
    expect(h.mails).toHaveLength(0);
  });

  it("a mail failure never fails the hand-off (best-effort) — the dispatch is already committed", async () => {
    const h = harness();
    const failing = new MarkFulfillmentShipped({
      ...h.deps,
      notifications: { notify: () => Promise.reject(new Error("mail down")) },
    });

    const result = await failing.execute({ ...IDS });

    expect(result.ok).toBe(true);
    expect(h.reload()?.status.value).toBe("shipment_dispatched");
  });
});
