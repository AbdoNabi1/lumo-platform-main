import type { Clock, IdGenerator } from "@platform/contracts";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import {
  planOrderRestock,
  snapshotRestockPools,
  type RestockLedgerFact,
  type RestockLineRequest,
  type RestockPlan,
  type RestockPlanInput,
  type RestockPoolSnapshotLine,
  type RestockRowFact,
} from "../domain/order-restock-plan";
import { RestockRefusalError, type RestockRefusalLine } from "../domain/restock-errors";
import {
  STOCK_QUANTITY_MAX,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
} from "../domain/stock-adjustment";
import { Quantity } from "../domain/value-objects/quantity";

export type { RestockLineRequest } from "../domain/order-restock-plan";

export interface RestockReturnedItemsInput {
  readonly tenantId: string;
  /** Canonical lowercase order UUID — the value written to `order_ref`. */
  readonly orderRef: string;
  /** Every spelling to read the ledger under (exact-string match); MUST include `orderRef`. */
  readonly orderRefAliases: readonly string[];
  /** What puts the units back, exactly one: the UUID of the return being accepted... */
  readonly returnRequestId?: string | undefined;
  /** ...or of the refund request that was paid. */
  readonly refundRequestId?: string | undefined;
  /** `Principal.id` of the staff member, non-blank. */
  readonly actorId: string;
  /** Persisted return-line order; NO duplicate `lineRef`. */
  readonly lines: readonly RestockLineRequest[];
  /** Every line of the locked order (the legacy-null rule needs the whole set). */
  readonly orderLineIdentities: readonly {
    readonly productId: string;
    readonly variantId: string | null;
  }[];
}

/** A snapshot decides nothing, so it needs no source and no staff member. */
export type RestockSnapshotInput = Omit<RestockReturnedItemsInput, "actorId"> &
  Partial<Pick<RestockReturnedItemsInput, "actorId">>;

/**
 * `restocked`: applied === requested. `capped`: applied < requested (including 0 = the proven deduction is
 * exhausted). `no_recorded_deduction`: no matching deduction at all (applied 0). Returns adds `no_stock_effect`.
 */
export type RestockLineOutcomeKind = "restocked" | "capped" | "no_recorded_deduction";

export interface RestockLineOutcome {
  readonly lineRef: string;
  readonly productId: string;
  readonly variantId: string | null;
  readonly requested: number;
  /** 0..requested. */
  readonly applied: number;
  /** requested − applied: 0 for a full restock, the whole request when nothing is taken back. */
  readonly shortfall: number;
  readonly outcome: RestockLineOutcomeKind;
  readonly itemId: string | null;
  readonly warehouseId: string | null;
}

export interface RestockRowEffect {
  readonly itemId: string;
  readonly warehouseId: string;
  /** Always `+q`. */
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
  readonly historyId: string;
}

export interface RestockReturnedItemsResult {
  readonly returnRequestId?: string;
  readonly refundRequestId?: string;
  readonly orderRef: string;
  /** Input order, one per line. */
  readonly outcomes: readonly RestockLineOutcome[];
  /** Ascending itemId; the ledger rows written by THIS call (empty for a preview). */
  readonly rows: readonly RestockRowEffect[];
}

export interface RestockReturnedItemsDeps {
  readonly items: InventoryItemRepository;
  readonly adjustments: InventoryAdjustmentLog;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** UUID source for ledger rows (`crypto.randomUUID` in production). */
  readonly newHistoryId: () => string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Pure input check; `null` = valid. Nothing is read or written before it passes. */
function validate(input: RestockSnapshotInput, readOnly = false): ValidationError | null {
  const issues: { field: string; message: string }[] = [];
  if (input.tenantId.length === 0) issues.push({ field: "tenantId", message: "is required" });
  if (!UUID.test(input.orderRef)) issues.push({ field: "orderRef", message: "must be a UUID" });
  if (!input.orderRefAliases.includes(input.orderRef)) {
    issues.push({ field: "orderRefAliases", message: "must include the canonical orderRef" });
  }
  const { returnRequestId, refundRequestId } = input;
  const sources = [returnRequestId, refundRequestId].filter((id) => id !== undefined);
  if (sources.length > 1 || (sources.length === 0 && !readOnly)) {
    issues.push({ field: "returnRequestId", message: "exactly one of a return and a refund" });
  }
  if (sources.some((id) => !UUID.test(id))) {
    const field = returnRequestId === undefined ? "refundRequestId" : "returnRequestId";
    issues.push({ field, message: "must be a UUID" });
  }
  if ((input.actorId ?? (readOnly ? "-" : "")).trim().length === 0)
    issues.push({ field: "actorId", message: "is required" });
  if (input.lines.length === 0) issues.push({ field: "lines", message: "at least one line" });
  const seen = new Set<string>();
  input.lines.forEach((line, index) => {
    const at = `lines[${index}]`;
    if (!UUID.test(line.lineRef)) {
      issues.push({ field: `${at}.lineRef`, message: "must be a UUID" });
    } else if (seen.has(line.lineRef.toLowerCase())) {
      issues.push({ field: `${at}.lineRef`, message: "must be unique within the input" });
    }
    seen.add(line.lineRef.toLowerCase());
    if (line.productId.length === 0) {
      issues.push({ field: `${at}.productId`, message: "is required" });
    }
    if (
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > STOCK_QUANTITY_MAX
    ) {
      issues.push({ field: `${at}.quantity`, message: "must be a positive integer" });
    }
    if (line.itemId !== null && !UUID.test(line.itemId)) {
      issues.push({ field: `${at}.itemId`, message: "must be a UUID" });
    }
  });
  return issues.length === 0 ? null : new ValidationError("Invalid returns restock", issues);
}

interface Planned {
  readonly plan: RestockPlan;
  readonly snapshot: ReadonlyMap<string, InventoryItem>;
}

interface Loaded {
  readonly entries: readonly InventoryAdjustmentEntry[];
  readonly snapshot: ReadonlyMap<string, InventoryItem>;
  readonly planInput: RestockPlanInput;
}

/** The read-only preview facts of one return (see {@link RestockReturnedItems.snapshotIn}). */
export interface RestockSnapshot {
  /** One entry per input line, in input order. */
  readonly lines: readonly RestockPoolSnapshotLine[];
  /** The earliest recorded `order_shipment` of the order across its aliases; `null` when it has none. */
  readonly firstShipmentAt: Date | null;
}

/**
 * Puts the units of an accepted return, or of a paid refund, back on the physical rows the order's own ledger took them from, inside the
 * CALLER's open, tenant-scoped transaction (the caller already holds the order lock). It never opens a transaction and
 * never retries. Only refusals decided BEFORE the first write come back as `err` (`ValidationError`,
 * `RestockRefusalError`); every later failure — a lost claim, a PK/CHECK/RLS error, a CAS `ConcurrencyError`, an outbox
 * failure — THROWS so the caller's transaction rolls everything back (claims included). A lost claim is
 * never read as a replay (B7): the coordinator's durable decision replay runs before this call.
 */
export class RestockReturnedItems {
  private readonly deps: RestockReturnedItemsDeps;

  constructor(deps: RestockReturnedItemsDeps) {
    this.deps = deps;
  }

  async executeIn(
    input: RestockReturnedItemsInput,
    tx: unknown,
  ): Promise<Result<RestockReturnedItemsResult, DomainError>> {
    const failure = validate(input);
    if (failure !== null) return err(failure);
    const planned = await this.plan(input, tx);
    if (planned instanceof RestockRefusalError) return err(planned);

    const { items, adjustments, idGenerator, clock, newHistoryId } = this.deps;
    const rows: RestockRowEffect[] = [];
    const { returnRequestId, refundRequestId } = input;
    // Ascending itemId (the deadlock rule): the planner already orders the groups.
    for (const group of planned.plan.groups) {
      const item = planned.snapshot.get(group.itemId);
      const quantity = Quantity.create(group.quantity);
      if (item === undefined || !quantity.ok) throw new Error("restock group has no valid row");
      item.receive(quantity.value, idGenerator.generate(), clock.now());
      const historyId = newHistoryId();
      const entry: InventoryAdjustmentAppend = {
        id: historyId,
        tenantId: input.tenantId,
        itemId: group.itemId,
        productRef: item.product.value,
        variantRef: group.variantRef,
        warehouseId: item.warehouseId.value,
        kind: refundRequestId === undefined ? "order_return" : "order_refund",
        reason: "return_restock",
        delta: group.quantity,
        onHandAfter: item.stockLevel.onHand,
        reservedAfter: item.stockLevel.reserved,
        actorId: input.actorId,
        note: null,
        orderRef: input.orderRef,
        ...(returnRequestId !== undefined ? { returnRequestId } : {}),
        ...(refundRequestId !== undefined ? { refundRequestId } : {}),
      };
      // Claim strictly BEFORE the save: only the transaction that inserted the ledger row may touch stock.
      const claimed =
        refundRequestId === undefined
          ? await adjustments.claimOrderReturn(entry, input.tenantId, tx)
          : await adjustments.claimOrderRefund(entry, input.tenantId, tx);
      if (!claimed) {
        const source =
          refundRequestId === undefined
            ? `return ${returnRequestId ?? ""}`
            : `refund ${refundRequestId}`;
        throw new Error(`${entry.kind} claim lost for (${source}, item ${group.itemId})`);
      }
      await items.save(item, input.tenantId, tx);
      rows.push({
        itemId: group.itemId,
        warehouseId: item.warehouseId.value,
        delta: group.quantity,
        onHandAfter: item.stockLevel.onHand,
        reservedAfter: item.stockLevel.reserved,
        historyId,
      });
    }
    return ok(result(input, planned, rows));
  }

  /** The same plan with no write at all: requested / applied / shortfall and the candidates, before the acceptance. */
  async previewIn(
    input: RestockReturnedItemsInput,
    tx: unknown,
  ): Promise<Result<RestockReturnedItemsResult, DomainError>> {
    const failure = validate(input);
    if (failure !== null) return err(failure);
    const planned = await this.plan(input, tx);
    if (planned instanceof RestockRefusalError) return err(planned);
    return ok(result(input, planned, []));
  }

  /**
   * What the accept preview needs, from the SAME reads and the SAME pool resolution as `executeIn` but with no
   * allocation and no write: per line every candidate with units left (before anything is allocated) and the pool
   * state, plus the instant of the order's first recorded shipment (the anchor of the manual-overlap advisory), or
   * `null` when the order has no recorded shipment. Only an input validation failure comes back as `err`.
   */
  async snapshotIn(
    input: RestockSnapshotInput,
    tx: unknown,
  ): Promise<Result<RestockSnapshot, DomainError>> {
    const failure = validate(input, true);
    if (failure !== null) return err(failure);
    const loaded = await this.load(input, tx);
    let firstShipmentAt: Date | null = null;
    for (const entry of loaded.entries) {
      if (entry.kind !== "order_shipment") continue;
      if (firstShipmentAt === null || entry.createdAt.getTime() < firstShipmentAt.getTime()) {
        firstShipmentAt = entry.createdAt;
      }
    }
    return ok({ lines: snapshotRestockPools(loaded.planInput), firstShipmentAt });
  }

  private async plan(
    input: RestockReturnedItemsInput,
    tx: unknown,
  ): Promise<Planned | RestockRefusalError> {
    const { snapshot, planInput } = await this.load(input, tx);
    const plan = planOrderRestock(planInput);

    const refused: RestockRefusalLine[] = [];
    let needsReview = false;
    for (const line of plan.lines) {
      if (line.kind === "review_required") {
        needsReview = true;
        refused.push({ lineRef: line.lineRef, reason: line.reason });
      } else if (line.kind === "location_required") {
        refused.push({ lineRef: line.lineRef, candidates: line.candidates });
      }
    }
    if (refused.length > 0) {
      return new RestockRefusalError(
        needsReview ? "RESTOCK_REVIEW_REQUIRED" : "RESTOCK_LOCATION_REQUIRED",
        refused,
      );
    }
    return { plan, snapshot };
  }

  /** The reads every plan starts from: the order's ledger, then one immutable snapshot of each product's rows. */
  private async load(input: RestockSnapshotInput, tx: unknown): Promise<Loaded> {
    const { items, adjustments } = this.deps;
    const entries = await adjustments.findOrderLedger(input.tenantId, input.orderRefAliases, tx);
    // One immutable pre-allocation snapshot per distinct product, ascending.
    const snapshot = new Map<string, InventoryItem>();
    for (const productId of [...new Set(input.lines.map((line) => line.productId))].sort()) {
      for (const item of await items.findByProduct(productId, input.tenantId, tx)) {
        snapshot.set(item.id.toString(), item);
      }
    }
    const ledger: RestockLedgerFact[] = entries.flatMap((entry) =>
      entry.kind === "order_shipment" ||
      entry.kind === "order_return" ||
      entry.kind === "order_refund"
        ? [
            {
              itemId: entry.itemId,
              kind: entry.kind,
              productRef: entry.productRef,
              variantRef: entry.variantRef,
              warehouseId: entry.warehouseId,
              delta: entry.delta,
              returnRequestId: entry.returnRequestId ?? null,
              refundRequestId: entry.refundRequestId ?? null,
            },
          ]
        : [],
    );
    const rows: RestockRowFact[] = [...snapshot.values()].map((item) => ({
      itemId: item.id.toString(),
      productRef: item.product.value,
      variantRef: item.variantRef,
      warehouseId: item.warehouseId.value,
      onHand: item.stockLevel.onHand,
      reserved: item.stockLevel.reserved,
    }));
    return {
      entries,
      snapshot,
      planInput: {
        ledger,
        rows,
        orderLineIdentities: input.orderLineIdentities,
        lines: input.lines,
        returnRequestId: input.returnRequestId,
        refundRequestId: input.refundRequestId,
      },
    };
  }
}

function result(
  input: RestockReturnedItemsInput,
  planned: Planned,
  rows: readonly RestockRowEffect[],
): RestockReturnedItemsResult {
  const variantOfGroup = new Map(planned.plan.groups.map((g) => [g.itemId, g.variantRef]));
  const warehouseOf = (itemId: string | null): string | null =>
    itemId === null ? null : (planned.snapshot.get(itemId)?.warehouseId.value ?? null);
  const outcomes = input.lines.map((line, index): RestockLineOutcome => {
    const entry = planned.plan.lines[index];
    const base = { lineRef: line.lineRef, productId: line.productId, requested: line.quantity };
    switch (entry?.kind) {
      case "planned":
        return {
          ...base,
          variantId: variantOfGroup.get(entry.itemId) ?? line.variantId,
          applied: entry.applied,
          shortfall: line.quantity - entry.applied,
          outcome: entry.applied === line.quantity ? "restocked" : "capped",
          itemId: entry.itemId,
          warehouseId: entry.warehouseId,
        };
      case "capped_zero":
        return {
          ...base,
          variantId: line.variantId,
          applied: 0,
          shortfall: line.quantity,
          outcome: "capped",
          itemId: entry.itemId,
          warehouseId: warehouseOf(entry.itemId),
        };
      case "no_recorded_deduction":
        return {
          ...base,
          variantId: line.variantId,
          applied: 0,
          shortfall: line.quantity,
          outcome: "no_recorded_deduction",
          itemId: null,
          warehouseId: null,
        };
      default:
        // refusals never reach here (`plan` returned them as an error)
        throw new Error(`line ${index} has no outcome`);
    }
  });
  const { returnRequestId, refundRequestId, orderRef } = input;
  return {
    ...(returnRequestId !== undefined ? { returnRequestId } : {}),
    ...(refundRequestId !== undefined ? { refundRequestId } : {}),
    orderRef,
    outcomes,
    rows,
  };
}
