import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { err, ok } from "@platform/types";
import { ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { InventoryItem } from "../domain/inventory-item";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { fid, FIXED_NOW, P1, TENANT_A, V1, W1 } from "../testing/stock-fixtures";
import { InMemoryInventoryAdjustmentLog } from "./in-memory-inventory-adjustment-log";
import { InMemoryInventoryItemRepository } from "./in-memory-inventory-item-repository";
import { InMemoryTenantUnitOfWork, outboxParticipant } from "./in-memory-tenant-unit-of-work";
import { InventoryEventTranslator } from "./inventory-event-translator";

beforeEach(() => {
  expect.hasAssertions();
});

function build() {
  let counter = 0;
  const idGenerator = { generate: () => fid(0x400 + (counter += 1)) };
  const clock = { now: () => FIXED_NOW };
  const outboxStore = new InMemoryOutboxStore();
  const items = new InMemoryInventoryItemRepository({
    outbox: new OutboxWriter({
      store: outboxStore,
      translator: new InventoryEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "inventory",
    }),
    context: rootEventContext(idGenerator),
  });
  const log = new InMemoryInventoryAdjustmentLog({ clock });
  const uow = new InMemoryTenantUnitOfWork([items, log, outboxParticipant(outboxStore)]);
  return { items, log, outboxStore, uow };
}

function stocked(n: number, quantity: number): InventoryItem {
  const product = ProductRef.create(P1);
  const warehouse = WarehouseId.create(W1);
  const q = Quantity.create(quantity);
  if (!product.ok || !warehouse.ok || !q.ok) throw new Error("fixture");
  const item = InventoryItem.create(
    UniqueEntityId.from(fid(0x200 + n)),
    product.value,
    warehouse.value,
    V1,
  );
  item.receive(q.value, "e", FIXED_NOW);
  return item;
}

async function writeEverything(
  app: ReturnType<typeof build>,
  tx: unknown,
  n: number,
): Promise<void> {
  await app.items.save(stocked(n, 5), TENANT_A, tx);
  await app.log.record(
    [
      {
        id: fid(0x300 + n),
        tenantId: TENANT_A,
        itemId: fid(0x200 + n),
        productRef: P1,
        variantRef: V1,
        warehouseId: W1,
        kind: "receive",
        reason: "received",
        delta: 5,
        onHandAfter: 5,
        reservedAfter: 0,
        actorId: "staff-1",
        note: null,
      },
    ],
    TENANT_A,
    tx,
  );
}

describe("InMemoryTenantUnitOfWork", () => {
  it("restores items, history and outbox when work throws", async () => {
    const app = build();
    await app.uow.run(TENANT_A, (tx) => writeEverything(app, tx, 1));
    expect(app.outboxStore.snapshot()).toHaveLength(1);

    await expect(
      app.uow.run(TENANT_A, async (tx) => {
        await writeEverything(app, tx, 2);
        throw new Error("boom after every write");
      }),
    ).rejects.toThrow("boom after every write");

    expect(await app.items.findById(fid(0x202), TENANT_A)).toBeNull();
    expect(await app.items.findById(fid(0x201), TENANT_A)).not.toBeNull();
    expect((await app.log.list({ first: 10 }, TENANT_A)).map((row) => row.id)).toEqual([
      fid(0x301),
    ]);
    expect(app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("commits when work resolves", async () => {
    const app = build();
    const result = await app.uow.run(TENANT_A, async (tx) => {
      await writeEverything(app, tx, 1);
      return "done";
    });
    expect(result).toBe("done");
    expect(await app.items.findById(fid(0x201), TENANT_A)).not.toBeNull();
    expect(await app.log.list({ first: 10 }, TENANT_A)).toHaveLength(1);
    expect(app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("serialises concurrent runs so a rollback cannot drop another run's writes", async () => {
    const app = build();
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];

    const failing = app.uow.run(TENANT_A, async (tx) => {
      order.push("first:start");
      await writeEverything(app, tx, 1);
      await gate;
      order.push("first:throw");
      throw new Error("first fails");
    });
    const succeeding = app.uow.run(TENANT_A, async (tx) => {
      order.push("second:start");
      await writeEverything(app, tx, 2);
      return "second ok";
    });
    await Promise.resolve();
    releaseFirst();

    await expect(failing).rejects.toThrow("first fails");
    await expect(succeeding).resolves.toBe("second ok");
    expect(order).toEqual(["first:start", "first:throw", "second:start"]);
    expect(await app.items.findById(fid(0x201), TENANT_A)).toBeNull();
    expect(await app.items.findById(fid(0x202), TENANT_A)).not.toBeNull();
    expect((await app.log.list({ first: 10 }, TENANT_A)).map((row) => row.id)).toEqual([
      fid(0x302),
    ]);
  });

  it("passes a fresh tx per run", async () => {
    const app = build();
    const seen: unknown[] = [];
    await app.uow.run(TENANT_A, async (tx) => void seen.push(tx));
    await app.uow.run(TENANT_A, async (tx) => void seen.push(tx));
    expect(seen).toHaveLength(2);
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen[0]).toEqual({});
  });

  it("a returned err Result is not a rollback and nothing was saved before it", async () => {
    const app = build();
    const refused = await app.uow.run(TENANT_A, async () =>
      err(new ValidationError("refused before any write", [])),
    );
    expect(refused.ok).toBe(false);
    const accepted = await app.uow.run(TENANT_A, async (tx) => {
      await writeEverything(app, tx, 1);
      return ok("kept");
    });
    expect(accepted.ok).toBe(true);
    expect(await app.items.findById(fid(0x201), TENANT_A)).not.toBeNull();
    expect(await app.log.list({ first: 10 }, TENANT_A)).toHaveLength(1);
  });

  it("keeps working after a failed run (the chain is not poisoned)", async () => {
    const app = build();
    await expect(
      app.uow.run(TENANT_A, async () => {
        throw new Error("first");
      }),
    ).rejects.toThrow("first");
    await expect(app.uow.run(TENANT_A, async () => "second")).resolves.toBe("second");
  });
});
