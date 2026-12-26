import type { Clock, IdGenerator } from "@platform/contracts";
import { UniqueEntityId } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { DomainError, ValidationError } from "@platform/utils";
import type { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { pickLocation } from "../domain/pick-location";
import { resolveStockRow } from "../domain/resolve-stock-row";
import { Quantity } from "../domain/value-objects/quantity";

/** More units an order asks to hold of one stock-tracked variant. */
export interface HoldUnits {
  readonly productId: string;
  readonly variantId: string;
  readonly quantity: number;
  /** "continue" = the shop keeps selling when out of stock: what there is is held. */
  readonly policy: "deny" | "continue";
}

export interface HoldOrderUnitsInput {
  readonly tenantId: string;
  /** The order id (== `Reservation.reference`). */
  readonly orderRef: string;
  /** The active locations, in their order. */
  readonly locationIds: readonly string[];
  readonly units: readonly HoldUnits[];
}

export interface StockShortage {
  readonly productId: string;
  readonly variantId: string;
  readonly requested: number;
  readonly available: number;
}

export class StockShortageError extends DomainError {
  readonly retryable = false;
  readonly shortages: readonly StockShortage[];

  constructor(shortages: readonly StockShortage[]) {
    super(`Not enough stock for ${shortages.map((line) => line.variantId).join(", ")}`, {
      code: "INSUFFICIENT_STOCK",
    });
    this.shortages = shortages;
  }
}

export interface HoldOrderUnitsDeps {
  readonly items: InventoryItemRepository;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

interface Plan {
  /** The rows to save, already holding the units. */
  readonly changed: ReadonlySet<InventoryItem>;
  readonly shortages: readonly StockShortage[];
  readonly held: number;
}

const byId = (a: InventoryItem, b: InventoryItem): number =>
  a.id.toString() < b.id.toString() ? -1 : a.id.toString() > b.id.toString() ? 1 : 0;

/**
 * Holds more units for an order inside the caller's transaction (it never opens one), which must hold the order lock.
 * Units of a variant the order holds already go on that row and under that reservation, wherever it is; a variant not
 * yet held goes to the location `pickLocation` names. All or nothing: one short "deny" line saves no row and every
 * short line is named. Rows are saved once each in ascending id; a conflict escapes, so the caller rolls back.
 */
export class HoldOrderUnits {
  private readonly deps: HoldOrderUnitsDeps;

  constructor(deps: HoldOrderUnitsDeps) {
    this.deps = deps;
  }

  async executeIn(
    input: HoldOrderUnitsInput,
    tx: unknown,
  ): Promise<Result<{ readonly held: number }, DomainError>> {
    const planned = await this.plan(input, tx);
    if (!planned.ok) return err(planned.error);
    const { changed, shortages, held } = planned.value;
    if (shortages.length > 0) return err(new StockShortageError(shortages));
    for (const row of [...changed].sort(byId)) await this.deps.items.save(row, input.tenantId, tx);
    return ok({ held });
  }

  /** The lines `executeIn` would refuse as short now. Reads only: nothing is saved. */
  async shortagesIn(
    input: HoldOrderUnitsInput,
    tx: unknown,
  ): Promise<Result<readonly StockShortage[], DomainError>> {
    const planned = await this.plan(input, tx);
    return planned.ok ? ok(planned.value.shortages) : err(planned.error);
  }

  /** The hold worked out on this call's own copies of the rows; saving them is the caller's step. */
  private async plan(input: HoldOrderUnitsInput, tx: unknown): Promise<Result<Plan, DomainError>> {
    const invalid = validate(input);
    if (invalid !== null) return err(invalid);

    // One object per row: two lines of one product can land on the same one.
    const rowsOf = new Map<string, readonly InventoryItem[]>();
    const changed = new Set<InventoryItem>();
    const shortages: StockShortage[] = [];
    let held = 0;
    for (const line of input.units) {
      let rows = rowsOf.get(line.productId);
      if (rows === undefined) {
        rows = await this.deps.items.findByProduct(line.productId, input.tenantId, tx);
        rowsOf.set(line.productId, rows);
      }
      const row = rowFor(rows, line, input);
      const available = row?.stockLevel.available ?? 0;
      if (line.policy === "deny" && available < line.quantity) {
        const { productId, variantId, quantity } = line;
        shortages.push({ productId, variantId, requested: quantity, available });
        continue;
      }
      const taken = Math.min(line.quantity, available);
      if (row === null || taken === 0) continue;
      this.holdOn(row, input.orderRef, taken);
      changed.add(row);
      held += taken;
    }
    return ok({ changed, shortages, held });
  }

  private holdOn(row: InventoryItem, orderRef: string, units: number): void {
    const eventId = this.deps.idGenerator.generate();
    const now = this.deps.clock.now();
    const own = row.reservations.find((reservation) => reservation.reference === orderRef);
    if (own !== undefined) {
      row.increaseReservation(own.id.toString(), units, eventId, now);
      return;
    }
    const quantity = Quantity.create(units);
    if (!quantity.ok) throw quantity.error;
    const reservationId = UniqueEntityId.from(this.deps.idGenerator.generate());
    row.reserve(reservationId, quantity.value, orderRef, eventId, now);
  }
}

/** The row these units go on, or null when the variant has none that could take them. */
function rowFor(
  rows: readonly InventoryItem[],
  line: HoldUnits,
  input: HoldOrderUnitsInput,
): InventoryItem | null {
  // The variant's row at a location, by the repository's own lookup rule (`findByProductAndWarehouse`).
  const at = (warehouseId: string): InventoryItem | null =>
    resolveStockRow(
      rows.filter((row) => row.warehouseId.value === warehouseId),
      line.variantId,
    );
  const holding = [...new Set(rows.map((row) => row.warehouseId.value))]
    .flatMap((warehouseId) => {
      const row = at(warehouseId);
      return row?.reservations.some((r) => r.reference === input.orderRef) === true ? [row] : [];
    })
    .sort(byId);
  if (holding[0] !== undefined) return holding[0];
  const chosen = pickLocation(
    input.locationIds.map((locationId) => ({
      locationId,
      available: at(locationId)?.stockLevel.available ?? 0,
    })),
    line.quantity,
  );
  return chosen === null ? null : at(chosen.locationId);
}

function validate(input: HoldOrderUnitsInput): ValidationError | null {
  const issues: { field: string; message: string }[] = [];
  if (input.tenantId.length === 0) issues.push({ field: "tenantId", message: "is required" });
  if (input.orderRef.length === 0) issues.push({ field: "orderRef", message: "is required" });
  const seen = new Set<string>();
  input.units.forEach((line, index) => {
    const field = `units[${index}]`;
    if (line.productId.length === 0 || line.variantId.length === 0) {
      issues.push({ field, message: "must name a product and a variant" });
    }
    if (seen.has(line.variantId)) issues.push({ field, message: "names a variant twice" });
    seen.add(line.variantId);
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      issues.push({ field, message: "must be whole units, one or more" });
    }
  });
  return issues.length === 0 ? null : new ValidationError("Invalid hold of units", issues);
}
