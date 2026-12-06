import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { isDomainError, ProductRef, UniqueEntityId } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError, ValidationError } from "@platform/utils";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { DEFAULT_REASON_BY_KIND, STOCK_QUANTITY_MAX } from "../domain/stock-adjustment";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import type { TenantUnitOfWork } from "./ports/tenant-unit-of-work";
import { parseStockWriteMeta, type StockWriteMeta } from "./stock-write-meta";
import { checkTargetShape, historyEntryFor, loadWritableRow } from "./stock-write-support";

interface AdjustInventoryBase extends StockWriteMeta {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly productId: string;
  readonly warehouseId: string;
  /** Plan 2B-1: the variant whose stock this is; absent = the product's only row (legacy). */
  readonly variantId?: string;
}

/**
 * Exactly one quantity per call:
 * - `onHand`: the corrected on-hand (legacy semantics: a missing row is a 404);
 * - `available`: the new available; on-hand becomes `available + reserved`, computed INSIDE the transaction;
 * - `delta`: a signed change; on-hand becomes `onHand + delta`.
 */
export type AdjustInventoryInput = AdjustInventoryBase &
  (
    | { readonly mode: "onHand"; readonly onHand: number }
    | { readonly mode: "available"; readonly available: number }
    | { readonly mode: "delta"; readonly delta: number }
  );

interface Levels {
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export type AdjustInventoryOutput = Levels &
  (
    | {
        readonly outcome: "adjusted" | "created";
        readonly itemId: string;
        /** `null` when the call carried no actor. */
        readonly historyId: string | null;
      }
    /** The computed change was 0: nothing was written (no row, no history, no event). */
    | { readonly outcome: "noop"; readonly itemId: string | null; readonly historyId: null }
  );

export interface AdjustInventoryDeps {
  readonly items: InventoryItemRepository;
  readonly adjustments: InventoryAdjustmentLog;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** UUID source for history rows (`crypto.randomUUID` in production). */
  readonly newHistoryId: () => string;
}

type Quantities = {
  readonly onHand?: unknown;
  readonly available?: unknown;
  readonly delta?: unknown;
};
const MODES = ["onHand", "available", "delta"] as const;

function invalid(field: string, message: string): ValidationError {
  return new ValidationError("Invalid stock quantity", [{ field, message }]);
}

/** Re-validates the union at runtime (the route's XOR body maps to it, direct callers are checked here too). */
function readQuantity(
  input: AdjustInventoryInput,
): Result<{ mode: (typeof MODES)[number]; value: number }, ValidationError> {
  const given = MODES.filter((key) => (input as Quantities)[key] !== undefined);
  const [only] = given;
  if (given.length !== 1 || only === undefined || input.mode !== only) {
    return err(
      invalid("mode", "send exactly one of onHand, available or delta, matching the mode"),
    );
  }
  const value = (input as Quantities)[only];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return err(invalid(only, "must be a whole number"));
  }
  if (only !== "delta" && value < 0) return err(invalid(only, "must not be negative"));
  if (Math.abs(value) > STOCK_QUANTITY_MAX) {
    return err(invalid(only, `must be at most ${STOCK_QUANTITY_MAX}`));
  }
  return ok({ mode: only, value });
}

/**
 * Corrects an item's stock — to an absolute on-hand, to an absolute available, or by a signed delta — emitting
 * `inventory.adjusted` (payload unchanged). A change of 0 is a no-op. When an actor is known, the history row is
 * written in the SAME tenant transaction as the item save and the outbox append (A2.3): any throw rolls all back.
 */
export class AdjustInventory implements UseCase<
  AdjustInventoryInput,
  AdjustInventoryOutput,
  DomainError
> {
  private readonly deps: AdjustInventoryDeps;

  constructor(deps: AdjustInventoryDeps) {
    this.deps = deps;
  }

  async execute(input: AdjustInventoryInput): Promise<Result<AdjustInventoryOutput, DomainError>> {
    const product = ProductRef.create(input.productId);
    if (!product.ok) return err(product.error);
    const warehouse = WarehouseId.create(input.warehouseId);
    if (!warehouse.ok) return err(warehouse.error);
    const shape = checkTargetShape(input);
    if (shape !== null) return err(shape);
    const meta = parseStockWriteMeta(input);
    if (!meta.ok) return err(meta.error);
    const quantity = readQuantity(input);
    if (!quantity.ok) return err(quantity.error);
    const { mode, value } = quantity.value;

    return this.deps.tenantUnitOfWork.run<Result<AdjustInventoryOutput, DomainError>>(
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

        let item: InventoryItem;
        let outcome: "adjusted" | "created";
        let newOnHand: number;
        if (existing === null) {
          // Legacy `{ onHand }` on a missing row keeps its 404; the new modes initialise the row.
          if (mode === "onHand") return err(new NotFoundError("Inventory item not found"));
          if (mode === "delta" && value < 0) {
            return err(invalid("delta", "cannot remove stock from a location that holds none"));
          }
          if (value === 0) {
            return ok({
              outcome: "noop",
              itemId: null,
              historyId: null,
              onHand: 0,
              reserved: 0,
              available: 0,
            });
          }
          item = InventoryItem.create(
            UniqueEntityId.from(this.deps.idGenerator.generate()),
            product.value,
            warehouse.value,
            input.variantId ?? null,
          );
          outcome = "created";
          newOnHand = value;
        } else {
          item = existing;
          outcome = "adjusted";
          const { onHand, reserved } = item.stockLevel;
          newOnHand =
            mode === "onHand" ? value : mode === "available" ? value + reserved : onHand + value;
          if (newOnHand > STOCK_QUANTITY_MAX) {
            return err(invalid(mode, "would push on-hand above the supported maximum"));
          }
          if (newOnHand < 0) {
            return err(invalid("delta", "would take on-hand below zero"));
          }
          if (newOnHand === onHand) {
            return ok({
              outcome: "noop",
              itemId: item.id.toString(),
              historyId: null,
              onHand,
              reserved,
              available: onHand - reserved,
            });
          }
        }

        const before = existing?.stockLevel.onHand ?? 0;
        try {
          item.adjust(newOnHand, this.deps.idGenerator.generate(), this.deps.clock.now());
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }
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
                kind: "adjust",
                reason: meta.value.reason ?? DEFAULT_REASON_BY_KIND.adjust,
                delta: newOnHand - before,
                actorId: input.actorId,
                note: meta.value.note,
              }),
            ],
            input.tenantId,
            tx,
          );
        }

        return ok({
          outcome,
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
