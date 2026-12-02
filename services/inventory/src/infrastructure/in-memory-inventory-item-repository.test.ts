import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { beforeEach, describe, expect, it } from "vitest";
import { InventoryItem } from "../domain/inventory-item";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { fid, FIXED_NOW, P1, TENANT_A, TENANT_B, V1, V2A, W1 } from "../testing/stock-fixtures";
import { InMemoryInventoryItemRepository } from "./in-memory-inventory-item-repository";
import { InMemoryTransaction } from "./in-memory-tenant-unit-of-work";
import { InventoryEventTranslator } from "./inventory-event-translator";

beforeEach(() => {
  expect.hasAssertions();
});

function build() {
  let counter = 0;
  const idGenerator = { generate: () => fid(0x400 + (counter += 1)) };
  const outboxStore = new InMemoryOutboxStore();
  const items = new InMemoryInventoryItemRepository({
    outbox: new OutboxWriter({
      store: outboxStore,
      translator: new InventoryEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => FIXED_NOW },
      producer: "inventory",
    }),
    context: rootEventContext(idGenerator),
  });
  return { items, outboxStore, idGenerator };
}

function newItem(n: number, variantRef: string | null = V1): InventoryItem {
  const product = ProductRef.create(P1);
  const warehouse = WarehouseId.create(W1);
  if (!product.ok || !warehouse.ok) throw new Error("fixture");
  return InventoryItem.create(
    UniqueEntityId.from(fid(0x200 + n)),
    product.value,
    warehouse.value,
    variantRef,
  );
}

function qty(value: number): Quantity {
  const quantity = Quantity.create(value);
  if (!quantity.ok) throw new Error("fixture");
  return quantity.value;
}

describe("InMemoryInventoryItemRepository (clone semantics, C5)", () => {
  it("returns a copy: mutating a loaded item without save leaves the store unchanged", async () => {
    const { items } = build();
    const item = newItem(1);
    item.receive(qty(5), "e1", FIXED_NOW);
    await items.save(item, TENANT_A);

    const loaded = await items.findById(fid(0x201), TENANT_A);
    loaded?.receive(qty(100), "e2", FIXED_NOW);

    const again = await items.findById(fid(0x201), TENANT_A);
    expect(again?.stockLevel.onHand).toBe(5);
    const byProduct = await items.findByProduct(P1, TENANT_A);
    expect(byProduct[0]?.stockLevel.onHand).toBe(5);
    const byWarehouse = await items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(byWarehouse?.stockLevel.onHand).toBe(5);
    expect(again).not.toBe(loaded);
  });

  it("save stores a copy: mutating the saved instance afterwards leaves the store unchanged", async () => {
    const { items } = build();
    const item = newItem(1);
    item.receive(qty(5), "e1", FIXED_NOW);
    await items.save(item, TENANT_A);

    item.receive(qty(7), "e2", FIXED_NOW);

    const stored = await items.findById(fid(0x201), TENANT_A);
    expect(stored?.stockLevel.onHand).toBe(5);
    expect(stored?.pullDomainEvents()).toEqual([]);
  });

  it("a save through a transaction is undone on rollback, restoring the previous row — and only that row", async () => {
    const { items } = build();
    const item = newItem(1);
    item.receive(qty(10), "e1", FIXED_NOW);
    item.reserve(UniqueEntityId.from(fid(0x501)), qty(3), "cart-1", "e2", FIXED_NOW);
    await items.save(item, TENANT_A);
    const tx = new InMemoryTransaction();

    const loaded = await items.findById(fid(0x201), TENANT_A);
    loaded?.releaseReservation(fid(0x501), "e3", FIXED_NOW);
    if (loaded !== null && loaded !== undefined) await items.save(loaded, TENANT_A, tx);
    await items.save(newItem(2, V2A), TENANT_A, tx);
    await items.save(newItem(3, V2A), TENANT_B, undefined); // another execution's write
    expect((await items.findById(fid(0x201), TENANT_A))?.reservations).toHaveLength(0);

    tx.rollback();

    const restored = await items.findById(fid(0x201), TENANT_A);
    expect(restored?.stockLevel.onHand).toBe(10);
    expect(restored?.stockLevel.reserved).toBe(3);
    expect(restored?.reservations.map((reservation) => reservation.id.toString())).toEqual([
      fid(0x501),
    ]);
    expect(await items.findById(fid(0x202), TENANT_A)).toBeNull();
    expect(await items.findById(fid(0x203), TENANT_B)).not.toBeNull();
  });

  it("a rollback never overwrites a row another execution replaced after the transactional save", async () => {
    const { items } = build();
    const tx = new InMemoryTransaction();
    const first = newItem(1);
    first.receive(qty(5), "e1", FIXED_NOW);
    await items.save(first, TENANT_A, tx);
    const theirs = await items.findById(fid(0x201), TENANT_A);
    theirs?.receive(qty(2), "e2", FIXED_NOW);
    if (theirs !== null && theirs !== undefined) await items.save(theirs, TENANT_A);

    tx.rollback();

    expect((await items.findById(fid(0x201), TENANT_A))?.stockLevel.onHand).toBe(7);
  });

  it("findByProductAndWarehouse still applies the legacy resolveStockRow rule", async () => {
    const { items } = build();
    const legacy = newItem(1, null);
    legacy.receive(qty(4), "e1", FIXED_NOW);
    await items.save(legacy, TENANT_A);

    // a sole legacy row serves ANY requested variant (legacy internal callers) …
    const forAnyVariant = await items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V2A);
    expect(forAnyVariant?.id.toString()).toBe(fid(0x201));
    // … and without a variant id it is the only row
    const withoutVariant = await items.findByProductAndWarehouse(P1, W1, TENANT_A);
    expect(withoutVariant?.id.toString()).toBe(fid(0x201));

    const exact = newItem(2, V1);
    exact.receive(qty(9), "e2", FIXED_NOW);
    await items.save(exact, TENANT_A);
    const nowExact = await items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(nowExact?.id.toString()).toBe(fid(0x202));
    expect(await items.findByProductAndWarehouse(P1, W1, TENANT_A)).toBeNull();
  });

  it("save still writes the pulled events to the outbox", async () => {
    const { items, outboxStore } = build();
    const item = newItem(1);
    item.receive(qty(5), "e1", FIXED_NOW);
    await items.save(item, TENANT_A);
    expect(outboxStore.snapshot()).toHaveLength(1);
  });
});
