import {
  AggregateRoot,
  BusinessRuleError,
  type ProductRef,
  type UniqueEntityId,
} from "@platform/domain";
import {
  InventoryAdjusted,
  type InventoryAdjustmentReason,
} from "./events/inventory-adjusted.event";
import { Reservation } from "./reservation";
import { Quantity } from "./value-objects/quantity";
import { StockLevel } from "./value-objects/stock-level";
import type { WarehouseId } from "./value-objects/warehouse-id";

interface InventoryItemProps {
  readonly product: ProductRef;
  readonly warehouseId: WarehouseId;
  readonly variantRef: string | null;
  stockLevel: StockLevel;
  readonly reservations: Reservation[];
}

/**
 * Tracks stock for a product at a warehouse. Every quantity change emits `inventory.adjusted`
 * (carrying the reason + resulting levels). Invariant violations throw `BusinessRuleError`.
 */
export class InventoryItem extends AggregateRoot<InventoryItemProps> {
  static create(
    id: UniqueEntityId,
    product: ProductRef,
    warehouseId: WarehouseId,
    variantRef: string | null = null,
  ): InventoryItem {
    return new InventoryItem(
      { product, warehouseId, variantRef, stockLevel: StockLevel.zero(), reservations: [] },
      id,
    );
  }

  /**
   * Rebuilds a persisted item exactly as stored — no domain events raised, persisted `version`
   * carried for optimistic locking (ADR-0003, G-12). Reservations must be the live set.
   */
  static reconstitute(
    id: UniqueEntityId,
    product: ProductRef,
    warehouseId: WarehouseId,
    stockLevel: StockLevel,
    reservations: readonly Reservation[],
    version: number,
    variantRef: string | null = null,
  ): InventoryItem {
    return new InventoryItem(
      { product, warehouseId, variantRef, stockLevel, reservations: [...reservations] },
      id,
      version,
    );
  }

  receive(quantity: Quantity, eventId: string, occurredAt: Date): void {
    this.props.stockLevel = this.props.stockLevel.receive(quantity.value);
    this.recordAdjustment("received", eventId, occurredAt);
  }

  adjust(onHand: number, eventId: string, occurredAt: Date): void {
    this.props.stockLevel = this.props.stockLevel.adjustTo(onHand);
    this.recordAdjustment("adjusted", eventId, occurredAt);
  }

  reserve(
    reservationId: UniqueEntityId,
    quantity: Quantity,
    reference: string,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.props.stockLevel = this.props.stockLevel.reserve(quantity.value);
    this.props.reservations.push(Reservation.create(reservationId, quantity, reference));
    this.recordAdjustment("reserved", eventId, occurredAt);
  }

  /** Holds `quantity` MORE units under a reservation, which keeps its identity (one hold per row and order). */
  increaseReservation(
    reservationId: string,
    quantity: number,
    eventId: string,
    occurredAt: Date,
  ): void {
    const index = this.props.reservations.findIndex((r) => r.id.toString() === reservationId);
    const reservation = this.props.reservations[index];
    if (reservation === undefined) throw new BusinessRuleError("Reservation not found");
    const total = Quantity.create(reservation.quantity.value + quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || !total.ok) {
      throw new BusinessRuleError("Reserve quantity must be a positive integer");
    }
    // Throws when not that many are available, before anything changed.
    this.props.stockLevel = this.props.stockLevel.reserve(quantity);
    this.props.reservations[index] = Reservation.create(
      reservation.id,
      total.value,
      reservation.reference,
    );
    this.recordAdjustment("reserved", eventId, occurredAt);
  }

  releaseReservation(reservationId: string, eventId: string, occurredAt: Date): void {
    const reservation = this.props.reservations.find((r) => r.id.toString() === reservationId);
    if (reservation === undefined) {
      throw new BusinessRuleError("Reservation not found");
    }
    this.props.reservations.splice(this.props.reservations.indexOf(reservation), 1);
    this.props.stockLevel = this.props.stockLevel.release(reservation.quantity.value);
    this.recordAdjustment("released", eventId, occurredAt);
  }

  /** Fulfills a reservation (ADR-0013 commit step) — removes it from the ledger and drops on-hand+reserved together. */
  commitReservation(reservationId: string, eventId: string, occurredAt: Date): void {
    const reservation = this.props.reservations.find((r) => r.id.toString() === reservationId);
    if (reservation === undefined) {
      throw new BusinessRuleError("Reservation not found");
    }
    this.props.reservations.splice(this.props.reservations.indexOf(reservation), 1);
    this.props.stockLevel = this.props.stockLevel.commit(reservation.quantity.value);
    this.recordAdjustment("committed", eventId, occurredAt);
  }

  /** Commit part or all of a reservation, preserving its identity for any remainder. */
  commitReservationQuantity(
    reservationId: string,
    quantity: number,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.takeFromReservation(reservationId, quantity, "Commit", (level) => level.commit(quantity));
    this.recordAdjustment("committed", eventId, occurredAt);
  }

  /** Give back part or all of a reservation: the units are for sale again; any remainder keeps its identity. */
  releaseReservationQuantity(
    reservationId: string,
    quantity: number,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.takeFromReservation(reservationId, quantity, "Release", (level) =>
      level.release(quantity),
    );
    this.recordAdjustment("released", eventId, occurredAt);
  }

  /** Validates and computes everything before the first mutation, so a refusal changes nothing. */
  private takeFromReservation(
    reservationId: string,
    quantity: number,
    verb: "Commit" | "Release",
    next: (level: StockLevel) => StockLevel,
  ): void {
    const index = this.props.reservations.findIndex((r) => r.id.toString() === reservationId);
    const reservation = this.props.reservations[index];
    if (reservation === undefined) throw new BusinessRuleError("Reservation not found");
    if (!Number.isInteger(quantity) || quantity < 1) {
      throw new BusinessRuleError(`${verb} quantity must be a positive integer`);
    }
    if (quantity > reservation.quantity.value) {
      throw new BusinessRuleError(`Cannot ${verb.toLowerCase()} more than the reservation holds`);
    }
    const level = next(this.props.stockLevel);
    if (quantity === reservation.quantity.value) {
      this.props.reservations.splice(index, 1);
    } else {
      const remainder = Quantity.create(reservation.quantity.value - quantity);
      if (!remainder.ok) throw new BusinessRuleError("Invalid reservation remainder");
      this.props.reservations[index] = Reservation.create(
        reservation.id,
        remainder.value,
        reservation.reference,
      );
    }
    this.props.stockLevel = level;
  }

  /** The out-leg of a warehouse-to-warehouse transfer — removes unreserved on-hand stock from this item. */
  transferOut(quantity: Quantity, eventId: string, occurredAt: Date): void {
    this.props.stockLevel = this.props.stockLevel.remove(quantity.value);
    this.recordAdjustment("transferred_out", eventId, occurredAt);
  }

  /** The in-leg of a warehouse-to-warehouse transfer — receives stock transferred from another item. */
  transferIn(quantity: Quantity, eventId: string, occurredAt: Date): void {
    this.props.stockLevel = this.props.stockLevel.receive(quantity.value);
    this.recordAdjustment("transferred_in", eventId, occurredAt);
  }

  get product(): ProductRef {
    return this.props.product;
  }

  get warehouseId(): WarehouseId {
    return this.props.warehouseId;
  }

  /**
   * Plan 2B-1: the Catalog variant this stock belongs to (bare id, never an FK). `null` on a legacy
   * product-level row written before variants were tracked; such a row is read as the stock of a
   * product's only variant (see `InventoryItemRepository.findByProductAndWarehouse`).
   */
  get variantRef(): string | null {
    return this.props.variantRef;
  }

  get stockLevel(): StockLevel {
    return this.props.stockLevel;
  }

  /** The live reservation set (persisted verbatim; releases remove entries). */
  get reservations(): readonly Reservation[] {
    return this.props.reservations;
  }

  private recordAdjustment(
    reason: InventoryAdjustmentReason,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.addDomainEvent(
      new InventoryAdjusted(
        { eventId, aggregateId: this.id, occurredAt },
        {
          productId: this.props.product.value,
          warehouseId: this.props.warehouseId.value,
          onHand: this.props.stockLevel.onHand,
          reserved: this.props.stockLevel.reserved,
          available: this.props.stockLevel.available,
          reason,
        },
      ),
    );
  }
}
