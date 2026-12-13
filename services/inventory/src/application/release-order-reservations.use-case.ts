import type { Clock, IdGenerator } from "@platform/contracts";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";

export interface ReleaseOrderReservationsInput {
  readonly tenantId: string;
  /** The order id (== `Reservation.reference`). */
  readonly orderRef: string;
  /** Products to scan; the cancel event carries no lines, so the caller reads them from the order. */
  readonly productIds: readonly string[];
}

export interface ReleaseOrderReservationsResult {
  /** Reservations released. */
  readonly released: number;
  /** Units those reservations held. */
  readonly units: number;
}

export interface ReleaseOrderReservationsDeps {
  readonly items: InventoryItemRepository;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

/**
 * Releases EVERY remaining reservation an order holds on the given products, inside the caller's transaction (it never
 * opens one). Used only by the single locked cancellation-cleanup transaction, after its commits: it re-reads each
 * product's rows with `findByProduct(…, tx)`, so after a partial commit only the remainder is released and no stale
 * aggregate is saved. One save per physical row; a CAS `ConcurrencyError` (or any other throw) escapes so the caller's
 * transaction rolls back. Reads are never swallowed: no reservation is `{ released: 0, units: 0 }`, a failed read throws.
 */
export class ReleaseOrderReservations {
  private readonly deps: ReleaseOrderReservationsDeps;

  constructor(deps: ReleaseOrderReservationsDeps) {
    this.deps = deps;
  }

  async executeIn(
    input: ReleaseOrderReservationsInput,
    tx: unknown,
  ): Promise<Result<ReleaseOrderReservationsResult, DomainError>> {
    const issues: { field: string; message: string }[] = [];
    if (input.tenantId.length === 0) issues.push({ field: "tenantId", message: "is required" });
    if (input.orderRef.length === 0) issues.push({ field: "orderRef", message: "is required" });
    if (issues.length > 0) return err(new ValidationError("Invalid reservation release", issues));

    const { items, idGenerator, clock } = this.deps;
    let released = 0;
    let units = 0;
    for (const productId of [...new Set(input.productIds)].sort()) {
      const rows = [...(await items.findByProduct(productId, input.tenantId, tx))].sort((a, b) =>
        a.id.toString() < b.id.toString() ? -1 : a.id.toString() > b.id.toString() ? 1 : 0,
      );
      for (const item of rows) {
        const held = item.reservations.filter((r) => r.reference === input.orderRef);
        if (held.length === 0) continue;
        for (const reservation of held) {
          item.releaseReservation(reservation.id.toString(), idGenerator.generate(), clock.now());
          released += 1;
          units += reservation.quantity.value;
        }
        await items.save(item, input.tenantId, tx);
      }
    }
    return ok({ released, units });
  }
}
