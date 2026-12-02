import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { isDomainError, ProductRef, UniqueEntityId } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError, ValidationError } from "@platform/utils";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { DEFAULT_REASON_BY_KIND, STOCK_QUANTITY_MAX } from "../domain/stock-adjustment";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import type { TenantUnitOfWork } from "./ports/tenant-unit-of-work";
import { parseStockWriteMeta, type StockWriteMeta } from "./stock-write-meta";
import { checkTargetShape, historyEntryFor, loadWritableRow } from "./stock-write-support";

export interface TransferStockInput extends StockWriteMeta {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly productId: string;
  /** Plan 2B-1: the variant whose stock this is; absent = the product's only row (legacy). */
  readonly variantId?: string;
  readonly sourceWarehouseId: string;
  readonly destinationWarehouseId: string;
  /** Positive integer, at most `STOCK_QUANTITY_MAX`. */
  readonly quantity: number;
}

export interface TransferStockOutput {
  readonly outcome: "transferred";
  readonly sourceAvailable: number;
  readonly destinationAvailable: number;
  readonly sourceItemId: string;
  readonly destinationItemId: string;
  /** Out-leg then in-leg; empty when the call carried no actor. */
  readonly historyIds: readonly [string, string] | readonly [];
}

export interface TransferStockDeps {
  readonly items: InventoryItemRepository;
  readonly adjustments: InventoryAdjustmentLog;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** UUID source for history rows (`crypto.randomUUID` in production). */
  readonly newHistoryId: () => string;
}

/**
 * Moves unreserved stock between two warehouses for the same product — source out-leg + destination in-leg in ONE
 * tenant transaction together with both history rows (A2.3): a failure of either leg, either save or the history
 * append persists nothing.
 */
export class TransferStock implements UseCase<
  TransferStockInput,
  TransferStockOutput,
  DomainError
> {
  private readonly deps: TransferStockDeps;

  constructor(deps: TransferStockDeps) {
    this.deps = deps;
  }

  async execute(input: TransferStockInput): Promise<Result<TransferStockOutput, DomainError>> {
    const product = ProductRef.create(input.productId);
    if (!product.ok) return err(product.error);
    const source = WarehouseId.create(input.sourceWarehouseId);
    if (!source.ok) return err(source.error);
    const destination = WarehouseId.create(input.destinationWarehouseId);
    if (!destination.ok) return err(destination.error);
    if (source.value.value === destination.value.value) {
      return err(
        new ValidationError("Cannot transfer stock to the same warehouse", [
          { field: "destinationWarehouseId", message: "must differ from sourceWarehouseId" },
        ]),
      );
    }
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

    return this.deps.tenantUnitOfWork.run<Result<TransferStockOutput, DomainError>>(
      input.tenantId,
      async (tx) => {
        const base = {
          tenantId: input.tenantId,
          productId: product.value.value,
          variantId: input.variantId,
          productHasSingleVariant: input.productHasSingleVariant,
        };
        const sourceItem = await loadWritableRow(
          this.deps.items,
          { ...base, warehouseId: source.value.value },
          tx,
        );
        if (sourceItem === null) {
          return err(new NotFoundError("Source inventory item not found"));
        }

        const existingDestination = await loadWritableRow(
          this.deps.items,
          { ...base, warehouseId: destination.value.value },
          tx,
        );
        if (
          existingDestination !== null &&
          existingDestination.stockLevel.onHand + input.quantity > STOCK_QUANTITY_MAX
        ) {
          return err(
            new ValidationError("Invalid quantity", [
              { field: "quantity", message: "would push on-hand above the supported maximum" },
            ]),
          );
        }
        const destinationItem =
          existingDestination ??
          InventoryItem.create(
            UniqueEntityId.from(this.deps.idGenerator.generate()),
            product.value,
            destination.value,
            input.variantId ?? null,
          );

        try {
          sourceItem.transferOut(
            quantity.value,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
          destinationItem.transferIn(
            quantity.value,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.items.save(sourceItem, input.tenantId, tx);
        await this.deps.items.save(destinationItem, input.tenantId, tx);

        let historyIds: readonly [string, string] | readonly [] = [];
        if (input.actorId !== undefined) {
          const outId = this.deps.newHistoryId();
          const inId = this.deps.newHistoryId();
          const shared = {
            tenantId: input.tenantId,
            requestedVariantId: input.variantId,
            actorId: input.actorId,
            note: meta.value.note,
          };
          // ONE append for both legs: one statement, one timestamp for the pair.
          await this.deps.adjustments.record(
            [
              historyEntryFor({
                ...shared,
                id: outId,
                item: sourceItem,
                kind: "transfer_out",
                reason: meta.value.reason ?? DEFAULT_REASON_BY_KIND.transfer_out,
                delta: -input.quantity,
              }),
              historyEntryFor({
                ...shared,
                id: inId,
                item: destinationItem,
                kind: "transfer_in",
                reason: meta.value.reason ?? DEFAULT_REASON_BY_KIND.transfer_in,
                delta: input.quantity,
              }),
            ],
            input.tenantId,
            tx,
          );
          historyIds = [outId, inId];
        }

        return ok({
          outcome: "transferred",
          sourceAvailable: sourceItem.stockLevel.available,
          destinationAvailable: destinationItem.stockLevel.available,
          sourceItemId: sourceItem.id.toString(),
          destinationItemId: destinationItem.id.toString(),
          historyIds,
        });
      },
    );
  }
}
