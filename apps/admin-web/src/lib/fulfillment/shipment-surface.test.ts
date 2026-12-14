import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  fulfillmentDto,
  newApiOrder,
  oldApiOrder,
  partialFacts,
  untouchedFacts,
} from "./test-fixtures";

const mocks = vi.hoisted(() => ({ list: vi.fn(), shipment: vi.fn() }));
vi.mock("@/lib/api/fulfillment", () => ({ fetchFulfillmentsByOrder: mocks.list }));
vi.mock("@/lib/api/shipping", () => ({ fetchShipmentByFulfillment: mocks.shipment }));

const { canStartShipmentOn, loadShipmentsOfOrder, shipmentStartRefusal } =
  await import("./shipment-surface");

beforeEach(() => {
  expect.hasAssertions();
  mocks.list.mockReset();
  mocks.shipment.mockReset();
});

const target = (
  allowed: boolean,
  targetFulfillmentId: string | null,
  reason: string | null = null,
) => untouchedFacts({ canUseWholeOrderCarrier: { allowed, reason, targetFulfillmentId } });

describe("canStartShipmentOn — only the exact whole-order target", () => {
  it("an older API keeps today's behaviour (its one fulfilment)", () => {
    expect(canStartShipmentOn(oldApiOrder(), "ful-1")).toBe(true);
    expect(shipmentStartRefusal(oldApiOrder())).toBeNull();
  });

  it.each([true, false])(
    "the named target (flag %s) may start; every other fulfilment may not",
    (partial) => {
      const order = newApiOrder({ partial, facts: target(true, "ful-2") });
      expect(canStartShipmentOn(order, "ful-2")).toBe(true);
      expect(canStartShipmentOn(order, "ful-1")).toBe(false);
      expect(canStartShipmentOn(order, "ful-3")).toBe(false);
    },
  );

  it("a disallowed target starts nowhere, even for the id it names, and carries the server's reason", () => {
    const order = newApiOrder({ partial: true, facts: target(false, "ful-2", "ALREADY_SHIPPED") });
    expect(canStartShipmentOn(order, "ful-2")).toBe(false);
    expect(shipmentStartRefusal(order)).toBe("ALREADY_SHIPPED");
  });

  it("allowed with no target (a new fulfilment would be needed) starts on no existing fulfilment", () => {
    expect(
      canStartShipmentOn(newApiOrder({ partial: true, facts: target(true, null) }), "ful-1"),
    ).toBe(false);
  });

  it("an unreasoned refusal falls back to the generic partial-unsupported code, never silence", () => {
    expect(shipmentStartRefusal(newApiOrder({ partial: true, facts: partialFacts() }))).toBe(
      "CARRIER_PARTIAL_UNSUPPORTED",
    );
    expect(
      shipmentStartRefusal(newApiOrder({ partial: true, facts: target(false, null, null) })),
    ).toBe("CARRIER_PARTIAL_UNSUPPORTED");
  });
});

describe("loadShipmentsOfOrder — failures stay failures", () => {
  it.each(["unauthorized", "not_found", "error"] as const)(
    "a %s list read is its own outcome",
    async (outcome) => {
      mocks.list.mockResolvedValue({ outcome, message: "x" });
      expect(await loadShipmentsOfOrder("order-1")).toEqual({ outcome });
      expect(mocks.shipment).not.toHaveBeenCalled();
    },
  );

  it("reads each fulfilment's shipment in order; one failed shipment read stays on its entry", async () => {
    const first = fulfillmentDto({ id: "ful-1" });
    const second = fulfillmentDto({ id: "ful-2" });
    mocks.list.mockResolvedValue({ outcome: "ok", fulfillments: [first, second] });
    mocks.shipment.mockImplementation(async (id: string) =>
      id === "ful-1" ? { outcome: "error", message: "boom" } : { outcome: "not_found" },
    );

    const loaded = await loadShipmentsOfOrder("order-1");

    expect(loaded.outcome).toBe("ok");
    if (loaded.outcome !== "ok") return;
    expect(loaded.entries.map((entry) => [entry.fulfillment.id, entry.shipment.outcome])).toEqual([
      ["ful-1", "error"],
      ["ful-2", "not_found"],
    ]);
  });

  it("an empty successful list is ok with no entries", async () => {
    mocks.list.mockResolvedValue({ outcome: "ok", fulfillments: [] });
    expect(await loadShipmentsOfOrder("order-1")).toEqual({ outcome: "ok", entries: [] });
  });
});
