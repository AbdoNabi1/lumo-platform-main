import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { DEFAULT_REASON_BY_KIND, STOCK_QUANTITY_MAX } from "../domain/stock-adjustment";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import type { TenantUnitOfWork } from "./ports/tenant-unit-of-work";
import { parseStockWriteMeta, type StockWriteMeta } from "./stock-write-meta";
import { checkTargetShape, historyEntryFor, loadWritableRow } from "./stock-write-support";

export interface ReceiveStockInput extends StockWriteMeta {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly productId: string;
  readonly warehouseId: string;
  /** Plan 2B-1: the variant whose stock this is; absent = the product's only row (legacy). */
  readonly variantId?: string;
  /** Positive integer, at most `STOCK_QUANTITY_MAX`. */
  readonly quantity: number;
}

export type ReceiveStockOutput = {
  readonly outcome: "received";
  readonly itemId: string;
  /** `null` when the call carried no actor (internal calls are not logged). */
  readonly historyId: string | null;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
};

export interface ReceiveStockDeps {
  readonly items: InventoryItemRepository;
  readonly adjustments: InventoryAdjustmentLog;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** UUID source for history rows (`crypto.randomUUID` in production). */
  readonly newHistoryId: () => string;
}

/**
 * Receives stock for a product at a warehouse, creating the item on first receipt. Item save, outbox append and
 * (when an actor is known) the history row share ONE tenant transaction: any throw rolls all of them back.
 */
export class ReceiveStock implements UseCase<ReceiveStockInput, ReceiveStockOutput, DomainError> {
  private readonly deps: ReceiveStockDeps;

  constructor(deps: ReceiveStockDeps) {
    this.deps = deps;
  }

  async execute(input: ReceiveStockInput): Promise<Result<ReceiveStockOutput, DomainError>> {
    const product = ProductRef.create(input.productId);
    if (!product.ok) return err(product.error);
    const warehouse = WarehouseId.create(input.warehouseId);
    if (!warehouse.ok) return err(warehouse.error);
    const quantity = Quantity.create(input.quantity);
    if (!quantity.ok) return err(quantity.error);
    if (input.quantity > STOCK_QUANTITY_MAX) {
      return err(
        new ValidationError("Invalid quantity", [
          { field: "quantity", message: `must be at most ${STOCK_QUANTITY_MAX}` },
        ]),
      );
    }
    const shape = checkTargetShape(input);
    if (shape !== null) return err(shape);
    const meta = parseStockWriteMeta(input);
    if (!meta.ok) return err(meta.error);

    return this.deps.tenantUnitOfWork.run<Result<ReceiveStockOutput, DomainError>>(
      input.tenantId,
      async (tx) => {
        const existing = await loadWritableRow(
          this.deps.items,
          {
            tenantId: input.tenantId,
            productId: product.value.value,
            warehouseId: warehouse.value.value,
            variantId: input.variantId,
            productHasSingleVariant: input.productHasSingleVariant,
          },
          tx,
        );
        if (existing !== null && existing.stockLevel.onHand + input.quantity > STOCK_QUANTITY_MAX) {
          return err(
            new ValidationError("Invalid quantity", [
              { field: "quantity", message: "would push on-hand above the supported maximum" },
            ]),
          );
        }
        const item =
          existing ??
          InventoryItem.create(
            UniqueEntityId.from(this.deps.idGenerator.generate()),
            product.value,
            warehouse.value,
            input.variantId ?? null,
          );

        item.receive(quantity.value, this.deps.idGenerator.generate(), this.deps.clock.now());
        await this.deps.items.save(item, input.tenantId, tx);

        let historyId: string | null = null;
        if (input.actorId !== undefined) {
          historyId = this.deps.newHistoryId();
          await this.deps.adjustments.record(
            [
              historyEntryFor({
                id: historyId,
                tenantId: input.tenantId,
                item,
                requestedVariantId: input.variantId,
                kind: "receive",
                reason: meta.value.reason ?? DEFAULT_REASON_BY_KIND.receive,
                delta: input.quantity,
                actorId: input.actorId,
                note: meta.value.note,
              }),
            ],
            input.tenantId,
            tx,
          );
        }

        return ok({
          outcome: "received",
          itemId: item.id.toString(),
          historyId,
          onHand: item.stockLevel.onHand,
          reserved: item.stockLevel.reserved,
          available: item.stockLevel.available,
        });
      },
    );
  }
}
