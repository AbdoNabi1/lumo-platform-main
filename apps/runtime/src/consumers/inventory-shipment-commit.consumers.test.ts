import { OrderStockCleanup } from "@platform/admin";
import { beforeEach, describe, expect, it } from "vitest";
import { buildRuntimeCore, type RuntimeCore } from "../composition";
import { loadRuntimeConfig } from "../config";
import {
  buildInventoryShipmentCommitConsumerRuntimes,
  INVENTORY_CANCEL_CLEANUP_GROUP,
  INVENTORY_SHIPMENT_COMMIT_GROUP,
} from "./inventory-shipment-commit.consumers";
import {
  InventoryCancelCleanupHandler,
  InventoryShipmentCommitHandler,
} from "./inventory-shipment-commit.handlers";

beforeEach(() => {
  expect.hasAssertions();
});

function core(): RuntimeCore {
  return buildRuntimeCore(
    loadRuntimeConfig({
      DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
      REDIS_URL: "redis://localhost:6379",
      AUTH_ISSUER_URL: "https://auth.morbeh.local",
      AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
      APP_ENV: "local",
    }),
  );
}

interface Inside {
  readonly consumerGroup: string;
  readonly topic: string;
  readonly deps: {
    readonly consumerGroup: string;
    readonly handler: {
      readonly handleAtomic?: unknown;
      readonly deps: { readonly cleanup: unknown };
    };
    readonly unitOfWork?: { readonly options?: unknown };
  };
}

describe("buildInventoryShipmentCommitConsumerRuntimes", () => {
  it("names the two consumer groups the owner SQL and the runbook refer to", () => {
    expect(INVENTORY_SHIPMENT_COMMIT_GROUP).toBe("inventory.shipment-commit");
    expect(INVENTORY_CANCEL_CLEANUP_GROUP).toBe("inventory.cancel-cleanup");
  });

  it("builds the dispatch consumer then the cancel consumer, each on its own group and topic", () => {
    const runtimes = buildInventoryShipmentCommitConsumerRuntimes(core());

    expect(runtimes.map((r) => `${r.consumerGroup}@${r.topic}`)).toEqual([
      "inventory.shipment-commit@fulfillment.order.shipment_dispatched.v1",
      "inventory.cancel-cleanup@orders.order.cancelled.v1",
    ]);
  });

  it("builds each with the atomic transaction envelope and the 30 s / 10 s transaction budget", () => {
    for (const runtime of buildInventoryShipmentCommitConsumerRuntimes(core())) {
      const { deps } = runtime as unknown as Inside;
      expect(typeof deps.handler.handleAtomic).toBe("function");
      expect(deps.unitOfWork).toBeDefined();
      expect(deps.unitOfWork).toMatchObject({ options: { timeoutMs: 30_000, maxWaitMs: 10_000 } });
    }
  });

  it("hands each group its own handler over ONE shared cleanup coordinator", () => {
    const [dispatch, cancel] = buildInventoryShipmentCommitConsumerRuntimes(core()).map(
      (r) => (r as unknown as Inside).deps.handler,
    );

    expect(dispatch).toBeInstanceOf(InventoryShipmentCommitHandler);
    expect(cancel).toBeInstanceOf(InventoryCancelCleanupHandler);
    expect(dispatch?.deps.cleanup).toBeInstanceOf(OrderStockCleanup);
    expect(dispatch?.deps.cleanup).toBe(cancel?.deps.cleanup);
  });

  it("the consumers are broker-less deliverable (the Postgres transport hands them rows directly)", () => {
    for (const runtime of buildInventoryShipmentCommitConsumerRuntimes(core())) {
      const candidate = runtime as unknown as { deliver?: unknown; deadLetter?: unknown };
      expect(typeof candidate.deliver).toBe("function");
      expect(typeof candidate.deadLetter).toBe("function");
    }
  });

  it("the cancel group shares its TOPIC with the tracking consumer but not its group (two groups, one topic)", () => {
    const groups = buildInventoryShipmentCommitConsumerRuntimes(core()).map((r) => r.consumerGroup);

    expect(groups).not.toContain("tracking.business.order-cancelled");
    expect(new Set(groups).size).toBe(2);
  });
});
