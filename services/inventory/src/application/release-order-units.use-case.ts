import type { Clock, IdGenerator } from "@platform/contracts";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import type { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";

/** One order line. EVERY line of a product must be given, with `quantity: 0` when none of it is given back. */
export interface OrderUnits {
  readonly productId: string;
  readonly variantId: string | null;
  /** Units the order gives back. */
  readonly quantity: number;
  /** Units the order must still take out of stock after that: net of refunds, less what already left stock. */
  readonly stillNeeded: number;
}

export interface ReleaseOrderUnitsInput {
  readonly tenantId: string;
  /** The order id (== `Reservation.reference`). */
  readonly orderRef: string;
  readonly units: readonly OrderUnits[];
}

export interface ReleaseOrderUnitsDeps {
  readonly items: InventoryItemRepository;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

const byId = (a: InventoryItem, b: InventoryItem): number =>
  a.id.toString() < b.id.toString() ? -1 : a.id.toString() > b.id.toString() ? 1 : 0;

/**
 * Gives back the units a refund took off an order, inside the caller's transaction, which must already hold the
 * order lock (it never opens one). An order can hold LESS than its lines ask for ("keep selling" reserves only what
 * is in stock), so it frees at most what is held beyond `stillNeeded`; nothing held frees nothing and is no error.
 *
 * A variant's spare units are counted on its own rows. When the product has a row or a line without a variant (old
 * data), one row may serve several lines, so the whole product shares one count.
 *
 * Rows are saved once each in ascending id. A conflict or a failed read escapes, so the caller rolls back.
 */
export class ReleaseOrderUnits {
  private readonly deps: ReleaseOrderUnitsDeps;

  constructor(deps: ReleaseOrderUnitsDeps) {
    this.deps = deps;
  }

  async executeIn(
    input: ReleaseOrderUnitsInput,
    tx: unknown,
  ): Promise<Result<{ readonly releasedUnits: number }, DomainError>> {
    const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
    const issues = input.units.flatMap((line, index) =>
      whole(line.quantity) && whole(line.stillNeeded)
        ? []
        : [{ field: `units[${index}]`, message: "must be whole units, zero or more" }],
    );
    if (input.tenantId.length === 0) issues.push({ field: "tenantId", message: "is required" });
    if (input.orderRef.length === 0) issues.push({ field: "orderRef", message: "is required" });
    if (issues.length > 0) return err(new ValidationError("Invalid release of units", issues));

    const changed = new Set<InventoryItem>();
    let releasedUnits = 0;
    const products = new Set(
      input.units.filter((line) => line.quantity > 0).map((line) => line.productId),
    );
    for (const productId of [...products].sort()) {
      const lines = input.units.filter((line) => line.productId === productId);
      const rows = (await this.deps.items.findByProduct(productId, input.tenantId, tx))
        .filter((row) => heldBy(row, input.orderRef) > 0)
        .sort(byId);
      const shared =
        lines.some((line) => line.variantId === null) ||
        rows.some((row) => row.variantRef === null);
      for (const line of lines) {
        const own = (variantId: string | null): boolean => shared || variantId === line.variantId;
        const held = rows
          .filter((row) => own(row.variantRef))
          .reduce((total, row) => total + heldBy(row, input.orderRef), 0);
        const needed = lines
          .filter((other) => own(other.variantId))
          .reduce((total, other) => total + other.stillNeeded, 0);
        let left = Math.min(line.quantity, held - needed);
        for (const row of rows) {
          if (left <= 0) break;
          if (
            line.variantId !== null &&
            row.variantRef !== null &&
            row.variantRef !== line.variantId
          ) {
            continue;
          }
          const taken = this.releaseFrom(row, input.orderRef, left);
          if (taken > 0) changed.add(row);
          left -= taken;
          releasedUnits += taken;
        }
      }
    }
    for (const row of [...changed].sort(byId)) await this.deps.items.save(row, input.tenantId, tx);
    return ok({ releasedUnits });
  }

  private releaseFrom(row: InventoryItem, orderRef: string, most: number): number {
    let taken = 0;
    for (const { id, quantity } of row.reservations.filter((r) => r.reference === orderRef)) {
      const part = Math.min(quantity.value, most - taken);
      if (part <= 0) break;
      row.releaseReservationQuantity(
        id.toString(),
        part,
        this.deps.idGenerator.generate(),
        this.deps.clock.now(),
      );
      taken += part;
    }
    return taken;
  }
}

function heldBy(row: InventoryItem, orderRef: string): number {
  return row.reservations
    .filter((reservation) => reservation.reference === orderRef)
    .reduce((total, reservation) => total + reservation.quantity.value, 0);
}
