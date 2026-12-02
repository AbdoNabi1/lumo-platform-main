import type { IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { AdjustInventory } from "../application/adjust-inventory.use-case";
import { ReceiveStock } from "../application/receive-stock.use-case";
import { TransferStock } from "../application/transfer-stock.use-case";
import { InventoryItem } from "../domain/inventory-item";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { InMemoryInventoryAdjustmentLog } from "../infrastructure/in-memory-inventory-adjustment-log";
import { InMemoryInventoryItemRepository } from "../infrastructure/in-memory-inventory-item-repository";
import {
  InMemoryTenantUnitOfWork,
  outboxParticipant,
} from "../infrastructure/in-memory-tenant-unit-of-work";
import { InventoryEventTranslator } from "../infrastructure/inventory-event-translator";
import { fid, FIXED_NOW, historyIdCounter, TENANT_A } from "./stock-fixtures";

/**
 * In-memory stock application for the T2 use-case tests: the three staff write use cases wired exactly as
 * `wireInventory` wires them (clone-on-read/save items, history log, outbox, rollback-capable tenant unit of work),
 * with deterministic ids (`fid(0x400+n)` for items/events, `fid(0x300+n)` for history) and a fixed clock.
 */
export function buildStockApp() {
  let counter = 0;
  const idGenerator: IdGenerator = { generate: () => fid(0x400 + (counter += 1)) };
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
  const adjustments = new InMemoryInventoryAdjustmentLog({ clock });
  const tenantUnitOfWork = new InMemoryTenantUnitOfWork([
    items,
    adjustments,
    outboxParticipant(outboxStore),
  ]);
  const deps = {
    items,
    adjustments,
    tenantUnitOfWork,
    idGenerator,
    clock,
    newHistoryId: historyIdCounter(),
  };

  /** Puts a stocked item straight into the store (no event, no history): `onHand` units, `reserved` of them held. */
  async function seed(
    n: number,
    where: { productId: string; warehouseId: string; variantId: string | null },
    onHand: number,
    reserved = 0,
    tenantId = TENANT_A,
  ): Promise<string> {
    const product = ProductRef.create(where.productId);
    const warehouse = WarehouseId.create(where.warehouseId);
    const quantity = Quantity.create(Math.max(onHand, 1));
    if (!product.ok || !warehouse.ok || !quantity.ok) throw new Error("fixture");
    const id = fid(0x200 + n);
    const item = InventoryItem.create(
      UniqueEntityId.from(id),
      product.value,
      warehouse.value,
      where.variantId,
    );
    if (onHand > 0) item.receive(quantity.value, "seed-event", FIXED_NOW);
    if (reserved > 0) {
      const held = Quantity.create(reserved);
      if (!held.ok) throw new Error("fixture");
      item.reserve(
        UniqueEntityId.from(fid(0x500 + n)),
        held.value,
        "seed-ref",
        "seed-event",
        FIXED_NOW,
      );
    }
    const outboxBefore = outboxStore.snapshot();
    await items.save(item, tenantId);
    // seeding is not part of the system under test: drop its outbox rows
    outboxStore.restore(outboxBefore);
    return id;
  }

  return {
    items,
    adjustments,
    outboxStore,
    tenantUnitOfWork,
    deps,
    receive: new ReceiveStock(deps),
    adjust: new AdjustInventory(deps),
    transfer: new TransferStock(deps),
    seed,
  };
}

export type StockApp = ReturnType<typeof buildStockApp>;
