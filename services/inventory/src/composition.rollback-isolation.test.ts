import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { wireInventory } from "./composition";
import {
  fid,
  FIXED_NOW,
  historyIdCounter,
  P1,
  P2,
  P3,
  P4,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  V3A,
  V4,
  W1,
} from "./testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

function wire() {
  let counter = 0;
  return wireInventory({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => fid(0x400 + (counter += 1)) },
    clock: { now: () => FIXED_NOW },
    newHistoryId: historyIdCounter(),
  });
}

type Wired = ReturnType<typeof wire>;

/** A promise plus its resolver — the test-owned gate that holds a staff write open at its history append. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

async function received(wired: Wired, tenantId: string, productId: string, variantId: string) {
  const response = await wired.inventory.receive({
    tenantId,
    productId,
    variantId,
    warehouseId: W1,
    quantity: 10,
  });
  expect(response.status).toBe(200);
}

async function stockOf(wired: Wired, tenantId: string, productId: string) {
  const items = await wired.inventoryItemRepository.findByProduct(productId, tenantId);
  const [item] = items;
  if (item === undefined || items.length !== 1)
    throw new Error(`expected one row for ${productId}`);
  return {
    onHand: item.stockLevel.onHand,
    reserved: item.stockLevel.reserved,
    reservations: item.reservations.map((reservation) => reservation.reference),
  };
}

describe("wireInventory — staff write rollback is scoped to its own transaction (in-memory)", () => {
  it("a failed staff write does not undo another tenant's completed reserve, commit, release or warehouse write", async () => {
    const wired = wire();
    // tenant A: the item the failing staff write adjusts
    await received(wired, TENANT_A, P1, V1);
    // tenant B: three items; Y and Z carry a reservation made BEFORE the staff write starts
    await received(wired, TENANT_B, P2, V2A);
    await received(wired, TENANT_B, P3, V3A);
    await received(wired, TENANT_B, P4, V4);
    const forY = await wired.inventory.reserve({
      tenantId: TENANT_B,
      productId: P3,
      warehouseId: W1,
      variantId: V3A,
      quantity: 2,
      reference: "order-y",
    });
    const forZ = await wired.inventory.reserve({
      tenantId: TENANT_B,
      productId: P4,
      warehouseId: W1,
      variantId: V4,
      quantity: 4,
      reference: "order-z",
    });
    expect([forY.status, forZ.status]).toEqual([201, 201]);
    const reservationOf = (response: { readonly body: unknown }): string =>
      (response.body as { readonly reservationId: string }).reservationId;
    await wired.drainOutbox(); // every earlier event is delivered; only the interleaved work is pending below

    // the staff write on tenant A is held open at its history append, then fails
    const entered = gate();
    const release = gate();
    vi.spyOn(wired.adjustmentLog, "record").mockImplementationOnce(async () => {
      entered.open();
      await release.opened;
      throw new Error("history failure");
    });
    const staff = wired.inventory.adjust({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId: W1,
      mode: "delta",
      delta: -3,
      actorId: "staff-1",
      reason: "damaged",
    });
    const staffOutcome = staff.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : "unknown"),
    );
    await entered.opened;

    // while it is in flight, other work completes through the global unit of work and the stores it shares
    const reserved = await wired.inventory.reserve({
      tenantId: TENANT_B,
      productId: P2,
      warehouseId: W1,
      variantId: V2A,
      quantity: 3,
      reference: "order-x",
    });
    const committed = await wired.inventory.commit({
      tenantId: TENANT_B,
      productId: P3,
      warehouseId: W1,
      variantId: V3A,
      reservationId: reservationOf(forY),
    });
    const released = await wired.inventory.release({
      tenantId: TENANT_B,
      productId: P4,
      warehouseId: W1,
      variantId: V4,
      reservationId: reservationOf(forZ),
    });
    const registered = await wired.warehouse.register({
      tenantId: TENANT_B,
      code: "B2",
      name: "Second location",
    });
    expect([reserved.status, committed.status, released.status, registered.status]).toEqual([
      201, 200, 200, 201,
    ]);

    release.open();
    await expect(staffOutcome).resolves.toBe("history failure");

    // the failed staff write left nothing behind …
    expect(await stockOf(wired, TENANT_A, P1)).toEqual({
      onHand: 10,
      reserved: 0,
      reservations: [],
    });
    expect(await wired.adjustmentLog.list({ first: 10 }, TENANT_A)).toEqual([]);
    // … and every completed write of the other tenant is intact
    expect(await stockOf(wired, TENANT_B, P2)).toEqual({
      onHand: 10,
      reserved: 3,
      reservations: ["order-x"],
    });
    expect(await stockOf(wired, TENANT_B, P3)).toEqual({
      onHand: 8,
      reserved: 0,
      reservations: [],
    });
    expect(await stockOf(wired, TENANT_B, P4)).toEqual({
      onHand: 10,
      reserved: 0,
      reservations: [],
    });
    const warehouses = await wired.warehouse.list({ tenantId: TENANT_B });
    expect(JSON.stringify(warehouses.body)).toContain("B2");
    // their outbox events survive (reserve, commit, release and warehouse registered), the staff event does not
    const before = wired.deliveredEventTypes.length;
    expect(await wired.drainOutbox()).toBe(4);
    expect(wired.deliveredEventTypes.slice(before).sort()).toEqual([
      "inventory.inventory_item.adjusted",
      "inventory.inventory_item.adjusted",
      "inventory.inventory_item.adjusted",
      "inventory.warehouse.registered",
    ]);
  });

  it("the failed staff write is still fully rolled back (item, history, outbox) after the interleaving", async () => {
    const wired = wire();
    await received(wired, TENANT_A, P1, V1);
    await wired.drainOutbox();
    vi.spyOn(wired.adjustmentLog, "record").mockRejectedValueOnce(new Error("history failure"));

    await expect(
      wired.inventory.adjust({
        tenantId: TENANT_A,
        productId: P1,
        variantId: V1,
        warehouseId: W1,
        mode: "delta",
        delta: -3,
        actorId: "staff-1",
        reason: "damaged",
      }),
    ).rejects.toThrow("history failure");

    expect(await stockOf(wired, TENANT_A, P1)).toEqual({
      onHand: 10,
      reserved: 0,
      reservations: [],
    });
    expect(await wired.drainOutbox()).toBe(0);
  });
});
