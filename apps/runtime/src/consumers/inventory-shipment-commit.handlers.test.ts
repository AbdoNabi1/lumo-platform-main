import type { TransactionClient } from "@platform/db";
import { MissingEnvelopeTenantError, type IntegrationEvent } from "@platform/domain-events";
import type { CleanupOutcome, DispatchCommitOutcome } from "@platform/admin";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InventoryCancelCleanupHandler,
  InventoryShipmentCommitHandler,
  type CancelledPayload,
  type DispatchedPayload,
  type ShipmentCommitCleanup,
} from "./inventory-shipment-commit.handlers";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "11111111-1111-4111-8111-111111111111";
const FULFILMENT = "22222222-2222-4222-8222-222222222222";
const ORDER = "33333333-3333-4333-8333-333333333333";
const MESSAGE = "44444444-4444-4444-8444-444444444444";

interface Harness {
  readonly calls: string[];
  readonly tx: TransactionClient;
  readonly logger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
  readonly commitDispatchedById: ReturnType<typeof vi.fn>;
  readonly cleanupOrder: ReturnType<typeof vi.fn>;
  readonly cleanup: ShipmentCommitCleanup;
  readonly scopes: unknown[][];
}

function harness(
  dispatch: DispatchCommitOutcome = { skipped: "pre_cutover" },
  cleanupOutcome: CleanupOutcome = { commits: [], released: 0, units: 0 },
): Harness {
  const calls: string[] = [];
  const scopes: unknown[][] = [];
  // `setTenantScope` is `tx.$executeRaw` + a tagged template: record it as one ordered "scope" call.
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push("scope");
      scopes.push([strings.join("?"), ...values]);
      return 1;
    }),
  } as unknown as TransactionClient;
  const commitDispatchedById = vi.fn(async () => {
    calls.push("commit");
    return dispatch;
  });
  const cleanupOrder = vi.fn(async () => {
    calls.push("cleanup");
    return cleanupOutcome;
  });
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return {
    calls,
    tx,
    logger,
    commitDispatchedById,
    cleanupOrder,
    scopes,
    cleanup: { commitDispatchedById, cleanupOrder } as unknown as ShipmentCommitCleanup,
  };
}

function dispatched(
  overrides: Partial<IntegrationEvent<DispatchedPayload>> = {},
): IntegrationEvent<DispatchedPayload> {
  return {
    messageId: MESSAGE,
    type: "fulfillment.order.shipment_dispatched",
    eventVersion: 1,
    aggregateId: FULFILMENT,
    aggregateType: "fulfillment_order",
    occurredAt: "2026-12-13T10:00:00.000Z",
    correlationId: "c",
    causationId: "c",
    tenantId: TENANT,
    metadata: {},
    payload: { orderRef: ORDER, fromStatus: "tracking_assigned", toStatus: "shipment_dispatched" },
    ...overrides,
  };
}

function cancelled(
  overrides: Partial<IntegrationEvent<CancelledPayload>> = {},
): IntegrationEvent<CancelledPayload> {
  return {
    messageId: MESSAGE,
    type: "orders.order.cancelled",
    eventVersion: 1,
    aggregateId: ORDER,
    aggregateType: "order",
    occurredAt: "2026-12-13T10:00:00.000Z",
    correlationId: "c",
    causationId: "c",
    tenantId: TENANT,
    metadata: {},
    payload: {
      orderNumber: "ORD-1",
      customerRef: "cust-1",
      fromStatus: "created",
      toStatus: "cancelled",
    },
    ...overrides,
  };
}

function dispatchHandler(h: Harness): InventoryShipmentCommitHandler {
  return new InventoryShipmentCommitHandler({
    cleanup: h.cleanup,
    logger: h.logger as never,
  });
}

function cancelHandler(h: Harness): InventoryCancelCleanupHandler {
  return new InventoryCancelCleanupHandler({ cleanup: h.cleanup, logger: h.logger as never });
}

describe("InventoryShipmentCommitHandler", () => {
  it("declares the topic it is routed by and rejects the non-atomic path", async () => {
    const handler = dispatchHandler(harness());

    expect(handler.eventType).toBe("fulfillment.order.shipment_dispatched");
    expect(handler.eventVersion).toBe(1);
    await expect(handler.handle()).rejects.toThrow(/requires the atomic path/);
  });

  it("scopes the transaction to the envelope tenant BEFORE anything is read", async () => {
    const h = harness();

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    expect(h.calls).toEqual(["scope", "commit"]);
    // the tenant is a bound parameter, never part of the statement text
    expect(h.scopes).toEqual([[expect.stringContaining("set_config('app.tenant_id'"), TENANT]]);
    expect(String(h.scopes[0]?.[0])).not.toContain(TENANT);
  });

  it("commits by the AGGREGATE id (never the order's newest fulfilment) in this very tx, passing the payload order", async () => {
    const h = harness();

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    expect(h.commitDispatchedById).toHaveBeenCalledTimes(1);
    expect(h.commitDispatchedById).toHaveBeenCalledWith(TENANT, FULFILMENT, h.tx, ORDER);
  });

  it("uses the envelope tenant, never the payload or a default", async () => {
    const h = harness();
    const other = "99999999-9999-4999-8999-999999999999";

    await dispatchHandler(h).handleAtomic(dispatched({ tenantId: other }), h.tx);

    expect(h.commitDispatchedById).toHaveBeenCalledWith(other, FULFILMENT, h.tx, ORDER);
    expect(h.scopes[0]?.[1]).toBe(other);
  });

  it.each([undefined, "", "   "])(
    "a missing envelope tenant (%j) throws before any statement or read",
    async (tenantId) => {
      const h = harness();
      const event = dispatched({ tenantId } as Partial<IntegrationEvent<DispatchedPayload>>);

      await expect(dispatchHandler(h).handleAtomic(event, h.tx)).rejects.toBeInstanceOf(
        MissingEnvelopeTenantError,
      );

      expect(h.calls).toEqual([]);
    },
  );

  it.each(["", "not-a-uuid", "22222222-2222-4222-8222-22222222222", `${FULFILMENT}x`])(
    "an aggregate id that is not a UUID (%j) is acknowledged with a legacy warning, nothing read",
    async (aggregateId) => {
      const h = harness();

      await expect(
        dispatchHandler(h).handleAtomic(dispatched({ aggregateId }), h.tx),
      ).resolves.toBeUndefined();

      expect(h.calls).toEqual(["scope"]);
      expect(h.commitDispatchedById).not.toHaveBeenCalled();
      expect(h.logger.warn).toHaveBeenCalledWith(
        "inventory.shipment_commit.skipped_legacy_payload",
        expect.objectContaining({ messageId: MESSAGE }),
      );
    },
  );

  it("a payload without an orderRef is acknowledged with a legacy warning, nothing committed", async () => {
    const h = harness();
    const event = dispatched({ payload: { fromStatus: "a", toStatus: "b" } as never });

    await dispatchHandler(h).handleAtomic(event, h.tx);

    expect(h.commitDispatchedById).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledWith(
      "inventory.shipment_commit.skipped_legacy_payload",
      expect.objectContaining({ messageId: MESSAGE }),
    );
  });

  it.each([
    ["fulfilment_not_found", "inventory.shipment_commit.fulfilment_not_found"],
    ["order_mismatch", "inventory.shipment_commit.order_mismatch"],
    ["order_not_found", "inventory.shipment_commit.order_not_found"],
    ["pre_cutover", "inventory.shipment_commit.pre_cutover"],
  ] as const)(
    "%s is acknowledged with one structured warning and no throw",
    async (skipped, log) => {
      const h = harness({ skipped });

      await expect(dispatchHandler(h).handleAtomic(dispatched(), h.tx)).resolves.toBeUndefined();

      expect(h.logger.warn).toHaveBeenCalledTimes(1);
      expect(h.logger.warn).toHaveBeenCalledWith(log, {
        messageId: MESSAGE,
        tenantId: TENANT,
        fulfillmentOrderId: FULFILMENT,
        orderId: ORDER,
      });
    },
  );

  it("a committed result is silent here (the coordinator already warned on every anomaly line)", async () => {
    const h = harness({
      result: {
        fulfillmentOrderId: FULFILMENT,
        orderRef: ORDER,
        outcomes: [
          {
            lineRef: "line:0:a",
            productId: "p",
            variantId: null,
            requested: 2,
            committed: 2,
            uncommitted: 0,
            reason: "committed",
            itemId: "i",
          },
        ],
        rows: [],
      },
    });

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    expect(h.logger.warn).not.toHaveBeenCalled();
    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it("a redelivery that finds every line already committed is an info `duplicate`, not a warning", async () => {
    const line = {
      lineRef: "line:0:a",
      productId: "p",
      variantId: null,
      requested: 2,
      committed: 0,
      uncommitted: 0,
      reason: "already_committed" as const,
      itemId: "i",
    };
    const h = harness({
      result: {
        fulfillmentOrderId: FULFILMENT,
        orderRef: ORDER,
        outcomes: [line, { ...line, lineRef: "line:1:b" }],
        rows: [],
      },
    });

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    expect(h.logger.info).toHaveBeenCalledWith("inventory.shipment_commit.duplicate", {
      messageId: MESSAGE,
      tenantId: TENANT,
      fulfillmentOrderId: FULFILMENT,
      orderId: ORDER,
    });
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it("a mix of committed and already-committed lines is not reported as a duplicate", async () => {
    const base = {
      productId: "p",
      variantId: null,
      requested: 1,
      uncommitted: 0,
      itemId: "i",
    };
    const h = harness({
      result: {
        fulfillmentOrderId: FULFILMENT,
        orderRef: ORDER,
        outcomes: [
          { ...base, lineRef: "line:0:a", committed: 1, reason: "committed" },
          { ...base, lineRef: "line:1:b", committed: 0, reason: "already_committed" },
        ],
        rows: [],
      },
    });

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    expect(h.logger.info).not.toHaveBeenCalled();
  });

  it("an error from the coordinator escapes (the runtime rolls back everything incl. the marker)", async () => {
    const h = harness();
    const failure = new Error("stock row write failed");
    h.commitDispatchedById.mockRejectedValueOnce(failure);

    await expect(dispatchHandler(h).handleAtomic(dispatched(), h.tx)).rejects.toBe(failure);
  });

  it("a failing tenant-scope statement escapes before the coordinator is reached", async () => {
    const h = harness();
    (
      h.tx as unknown as { $executeRaw: ReturnType<typeof vi.fn> }
    ).$executeRaw.mockRejectedValueOnce(new Error("set_config failed"));

    await expect(dispatchHandler(h).handleAtomic(dispatched(), h.tx)).rejects.toThrow(
      "set_config failed",
    );

    expect(h.commitDispatchedById).not.toHaveBeenCalled();
  });

  it("logs ids only — never customer data", async () => {
    const h = harness({ skipped: "order_mismatch" });

    await dispatchHandler(h).handleAtomic(dispatched(), h.tx);

    const logged = JSON.stringify([h.logger.warn.mock.calls, h.logger.info.mock.calls]);
    expect(logged).not.toMatch(/cust-1|ORD-1|@/);
  });
});

describe("InventoryCancelCleanupHandler", () => {
  it("declares the topic it is routed by and rejects the non-atomic path", async () => {
    const handler = cancelHandler(harness());

    expect(handler.eventType).toBe("orders.order.cancelled");
    expect(handler.eventVersion).toBe(1);
    await expect(handler.handle()).rejects.toThrow(/requires the atomic path/);
  });

  it("scopes to the envelope tenant, then cleans up the order named by the AGGREGATE id in this tx", async () => {
    const h = harness();

    await cancelHandler(h).handleAtomic(cancelled(), h.tx);

    expect(h.calls).toEqual(["scope", "cleanup"]);
    expect(h.scopes[0]?.[1]).toBe(TENANT);
    expect(h.cleanupOrder).toHaveBeenCalledWith(TENANT, ORDER, h.tx);
  });

  it("the payload carries no order id: a payload-borne order number is never used as one", async () => {
    const h = harness();

    await cancelHandler(h).handleAtomic(cancelled(), h.tx);

    expect(JSON.stringify(h.cleanupOrder.mock.calls)).not.toContain("ORD-1");
  });

  it.each([undefined, "", "   "])(
    "a missing envelope tenant (%j) throws before any statement or read",
    async (tenantId) => {
      const h = harness();
      const event = cancelled({ tenantId } as Partial<IntegrationEvent<CancelledPayload>>);

      await expect(cancelHandler(h).handleAtomic(event, h.tx)).rejects.toBeInstanceOf(
        MissingEnvelopeTenantError,
      );

      expect(h.calls).toEqual([]);
    },
  );

  it.each(["", "ORD-1", "33333333-3333-4333-8333-33333333333", `${ORDER}-`])(
    "an aggregate id that is not a UUID (%j) is acknowledged with a legacy warning",
    async (aggregateId) => {
      const h = harness();

      await cancelHandler(h).handleAtomic(cancelled({ aggregateId }), h.tx);

      expect(h.cleanupOrder).not.toHaveBeenCalled();
      expect(h.logger.warn).toHaveBeenCalledWith(
        "inventory.cancel_cleanup.skipped_legacy_payload",
        expect.objectContaining({ messageId: MESSAGE }),
      );
    },
  );

  it("an unknown order is acknowledged with a warning", async () => {
    const h = harness(undefined, { skipped: "order_not_found" });

    await expect(cancelHandler(h).handleAtomic(cancelled(), h.tx)).resolves.toBeUndefined();

    expect(h.logger.warn).toHaveBeenCalledWith("inventory.cancel_cleanup.order_not_found", {
      messageId: MESSAGE,
      tenantId: TENANT,
      orderId: ORDER,
    });
  });

  it("reports what was settled, counts only", async () => {
    const h = harness(undefined, {
      commits: [{} as never, {} as never],
      released: 3,
      units: 7,
    });

    await cancelHandler(h).handleAtomic(cancelled(), h.tx);

    expect(h.logger.info).toHaveBeenCalledWith("inventory.cancel_cleanup.settled", {
      messageId: MESSAGE,
      tenantId: TENANT,
      orderId: ORDER,
      commits: 2,
      released: 3,
      units: 7,
    });
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  it("an error from the cleanup escapes (whole-transaction rollback + retry/DLQ)", async () => {
    const h = harness();
    const failure = Object.assign(new Error("could not obtain lock"), { code: "55P03" });
    h.cleanupOrder.mockRejectedValueOnce(failure);

    await expect(cancelHandler(h).handleAtomic(cancelled(), h.tx)).rejects.toBe(failure);
  });
});
