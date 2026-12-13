import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import {
  resolveCommitTarget,
  type CommitRowFacts,
  type OrderLineIdentity,
} from "../domain/resolve-commit-target";
import { STOCK_QUANTITY_MAX, type InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import type { TenantUnitOfWork } from "./ports/tenant-unit-of-work";
import { withTransactionRetry } from "./transaction-retry";

export interface CommitFulfillmentStockLine {
  /** Caller identity of the source line, unique within one input (`line:<index>:<orderItemRef-or-legacy>`). */
  readonly lineRef: string;
  readonly productId: string;
  /** EFFECTIVE variant, from the validated order line; absent only for old rows with no resolvable variant. */
  readonly variantId?: string;
  /** Positive integer, at most `STOCK_QUANTITY_MAX`. */
  readonly quantity: number;
}

export interface CommitFulfillmentStockInput {
  readonly tenantId: string;
  /** UUID of the dispatched fulfilment. */
  readonly fulfillmentOrderId: string;
  /** The order id (== `Reservation.reference`). */
  readonly orderRef: string;
  readonly lines: readonly CommitFulfillmentStockLine[];
  /** Authoritative identities of EVERY order line; REQUIRED when any line lacks `variantId`. */
  readonly orderLineIdentities?: readonly OrderLineIdentity[];
}

export type CommitLineReason =
  "committed" | "shortfall" | "already_committed" | "not_reserved" | "ambiguous_variant";

export interface CommitLineOutcome {
  readonly lineRef: string;
  readonly productId: string;
  readonly variantId: string | null;
  readonly requested: number;
  readonly committed: number;
  /** `committed + uncommitted === requested`, except `already_committed` (0 / 0). */
  readonly uncommitted: number;
  readonly reason: CommitLineReason;
  /** The physical row the line resolved to; null when none resolved. */
  readonly itemId: string | null;
}

export interface CommitStockRowEffect {
  readonly itemId: string;
  readonly warehouseId: string;
  /** Always `-q`. */
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
}

export interface CommitFulfillmentStockResult {
  readonly fulfillmentOrderId: string;
  readonly orderRef: string;
  /** Input order, one per line. */
  readonly outcomes: readonly CommitLineOutcome[];
  /** One per physical row claimed by THIS call (== the ledger rows it wrote). */
  readonly rows: readonly CommitStockRowEffect[];
}

export interface CommitFulfillmentStockDeps {
  readonly items: InventoryItemRepository;
  readonly adjustments: InventoryAdjustmentLog;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** UUID source for ledger rows (`crypto.randomUUID` in production). */
  readonly newHistoryId: () => string;
  /**
   * Takes the order's stock lock (`lockOrderForStock`) as the FIRST statement of `execute`'s own transaction. The
   * Prisma composition passes an adapter; the in-memory one passes none (it has no locks). `executeIn` never calls it.
   */
  readonly lockOrder?: (tx: unknown, tenantId: string, orderRef: string) => Promise<void>;
  /** Whole-attempt retries of `execute` (default 5). */
  readonly maxAttempts?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_ATTEMPTS = 5;

interface RowSnapshot {
  readonly facts: CommitRowFacts;
  readonly item: InventoryItem;
}

interface ResolvedLine {
  readonly index: number;
  readonly line: CommitFulfillmentStockLine;
  readonly row: RowSnapshot;
}

/** Pure input check; `null` = valid. Nothing is read or written before it passes. */
function validate(input: CommitFulfillmentStockInput): ValidationError | null {
  const issues: { field: string; message: string }[] = [];
  if (input.tenantId.length === 0) issues.push({ field: "tenantId", message: "is required" });
  if (input.orderRef.length === 0) issues.push({ field: "orderRef", message: "is required" });
  if (!UUID.test(input.fulfillmentOrderId)) {
    issues.push({ field: "fulfillmentOrderId", message: "must be a UUID" });
  }
  if (input.lines.length === 0) issues.push({ field: "lines", message: "at least one line" });
  const seen = new Set<string>();
  input.lines.forEach((line, index) => {
    const at = `lines[${index}]`;
    if (line.lineRef.length === 0) issues.push({ field: `${at}.lineRef`, message: "is required" });
    else if (seen.has(line.lineRef)) {
      issues.push({ field: `${at}.lineRef`, message: "must be unique within the input" });
    }
    seen.add(line.lineRef);
    if (line.productId.length === 0) {
      issues.push({ field: `${at}.productId`, message: "is required" });
    }
    if (
      !Number.isInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > STOCK_QUANTITY_MAX
    ) {
      issues.push({ field: `${at}.quantity`, message: "must be a positive integer" });
    }
    if (line.variantId === undefined && input.orderLineIdentities === undefined) {
      issues.push({
        field: `${at}.variantId`,
        message: "is required unless orderLineIdentities is supplied",
      });
    }
  });
  return issues.length === 0
    ? null
    : new ValidationError("Invalid fulfilment stock commit", issues);
}

/**
 * Commits the reserved stock of ONE dispatched fulfilment (D6): per physical stock row, `min(Σ requested, remaining
 * reservation)` units leave On hand and Committed, with exactly one ledger row (`order_shipment`, no actor) and one
 * stock save per (fulfilment, stock row). The ledger claim is the exactly-once key; it is taken strictly BEFORE the
 * stock save, so only the claimant mutates stock.
 */
export class CommitFulfillmentStock implements UseCase<
  CommitFulfillmentStockInput,
  CommitFulfillmentStockResult,
  DomainError
> {
  private readonly deps: CommitFulfillmentStockDeps;

  constructor(deps: CommitFulfillmentStockDeps) {
    this.deps = deps;
  }

  /**
   * Opens a tenant transaction, takes the order lock (when wired) and commits; the WHOLE attempt — fresh transaction,
   * fresh reads — is retried on a CAS `ConcurrencyError`, a lock timeout, a deadlock or Prisma `P2034`.
   */
  async execute(
    input: CommitFulfillmentStockInput,
  ): Promise<Result<CommitFulfillmentStockResult, DomainError>> {
    const failure = validate(input);
    if (failure !== null) return err(failure);
    const { lockOrder, tenantUnitOfWork } = this.deps;
    return withTransactionRetry(this.deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS, () =>
      tenantUnitOfWork.run<Result<CommitFulfillmentStockResult, DomainError>>(
        input.tenantId,
        async (tx) => {
          if (lockOrder !== undefined) await lockOrder(tx, input.tenantId, input.orderRef);
          return ok(await this.commit(input, tx));
        },
      ),
    );
  }

  /**
   * NEVER opens a transaction and never retries: `tx` is the caller's open, tenant-scoped transaction (consumer inbox
   * tx / reconciler / cancel cleanup). PRECONDITION: the caller already holds `lockOrderForStock` for `orderRef` in
   * this same `tx`. A `ConcurrencyError` or any other throw escapes, so the caller's transaction rolls everything back
   * (claims included); a returned `err` is only ever an input validation failure, before any read or write.
   */
  async executeIn(
    input: CommitFulfillmentStockInput,
    tx: unknown,
  ): Promise<Result<CommitFulfillmentStockResult, DomainError>> {
    const failure = validate(input);
    if (failure !== null) return err(failure);
    return ok(await this.commit(input, tx));
  }

  private async commit(
    input: CommitFulfillmentStockInput,
    tx: unknown,
  ): Promise<CommitFulfillmentStockResult> {
    const { items, adjustments, idGenerator, clock, newHistoryId } = this.deps;
    const { tenantId, fulfillmentOrderId, orderRef, lines } = input;

    // 1. Ledger first: a fully consumed replay must read as already_committed, not as "no reservation".
    const ledger = await adjustments.findOrderShipments(fulfillmentOrderId, tenantId, tx);
    const committedItemIds = new Set(ledger.map((entry) => entry.itemId));

    // 2. Immutable snapshot: plain facts per row, read once per product, never re-resolved after a mutation.
    const snapshots = new Map<string, readonly RowSnapshot[]>();
    for (const productId of [...new Set(lines.map((line) => line.productId))].sort()) {
      const rows = await items.findByProduct(productId, tenantId, tx);
      snapshots.set(
        productId,
        rows.map((item) => {
          const reservation = item.reservations.find((r) => r.reference === orderRef);
          return {
            item,
            facts: {
              itemId: item.id.toString(),
              warehouseId: item.warehouseId.value,
              variantRef: item.variantRef,
              reservation:
                reservation === undefined
                  ? null
                  : { id: reservation.id.toString(), quantity: reservation.quantity.value },
              committedHere: committedItemIds.has(item.id.toString()),
            },
          };
        }),
      );
    }

    // 3. Resolve every line to at most one physical row.
    const outcomes: (CommitLineOutcome | null)[] = lines.map(() => null);
    const groups = new Map<string, ResolvedLine[]>();
    lines.forEach((line, index) => {
      const rows = snapshots.get(line.productId) ?? [];
      const resolution = resolveCommitTarget(
        line,
        rows.map((row) => row.facts),
        input.orderLineIdentities,
      );
      if (resolution.kind === "unresolved") {
        outcomes[index] = lineOutcome(line, resolution.reason, 0, null);
        return;
      }
      const row = rows.find((candidate) => candidate.facts.itemId === resolution.row.itemId);
      if (row === undefined) throw new Error("resolved row missing from the snapshot");
      const group = groups.get(row.facts.itemId) ?? [];
      group.push({ index, line, row });
      groups.set(row.facts.itemId, group);
    });

    // 4-5. Per physical row, in ascending itemId order (never two executions locking rows in opposite orders).
    const effects: CommitStockRowEffect[] = [];
    for (const itemId of [...groups.keys()].sort()) {
      const group = groups.get(itemId) ?? [];
      const [first] = group;
      if (first === undefined) continue;
      const { facts, item } = first.row;
      const settleReplay = () => {
        for (const member of group) {
          outcomes[member.index] = lineOutcome(member.line, "already_committed", 0, facts.itemId);
        }
      };

      if (facts.committedHere || facts.reservation === null) {
        // `committedHere` replay (consumption, or a surviving remainder, is not touched again). A row without a
        // reservation cannot reach here: resolution only accepts qualifying rows.
        settleReplay();
        continue;
      }

      const requested = group.reduce((sum, member) => sum + member.line.quantity, 0);
      const quantity = Math.min(requested, facts.reservation.quantity);
      item.commitReservationQuantity(
        facts.reservation.id,
        quantity,
        idGenerator.generate(),
        clock.now(),
      );
      const entry: InventoryAdjustmentAppend = {
        id: newHistoryId(),
        tenantId,
        itemId: facts.itemId,
        productRef: item.product.value,
        variantRef: effectiveVariant(group, input.orderLineIdentities, facts),
        warehouseId: facts.warehouseId,
        kind: "order_shipment",
        reason: "correction",
        delta: -quantity,
        onHandAfter: item.stockLevel.onHand,
        reservedAfter: item.stockLevel.reserved,
        actorId: null,
        note: null,
        orderRef,
        fulfillmentOrderId,
      };

      // Claim strictly BEFORE the save: only the transaction that inserted the shipment row may touch stock.
      if (!(await adjustments.claimOrderShipment(entry, tenantId, tx))) {
        settleReplay(); // a concurrent run of the same fulfilment won; discard `item`
        continue;
      }
      await items.save(item, tenantId, tx);
      effects.push({
        itemId: facts.itemId,
        warehouseId: facts.warehouseId,
        delta: -quantity,
        onHandAfter: item.stockLevel.onHand,
        reservedAfter: item.stockLevel.reserved,
      });

      // 6. Allocate the committed quantity over the lines in input order.
      let remaining = quantity;
      for (const member of group) {
        const committed = Math.min(member.line.quantity, remaining);
        remaining -= committed;
        outcomes[member.index] = lineOutcome(
          member.line,
          committed === member.line.quantity ? "committed" : "shortfall",
          committed,
          facts.itemId,
        );
      }
    }

    return {
      fulfillmentOrderId,
      orderRef,
      outcomes: outcomes.map((outcome, index) => {
        if (outcome === null) throw new Error(`line ${index} has no outcome`);
        return outcome;
      }),
      rows: effects,
    };
  }
}

function lineOutcome(
  line: CommitFulfillmentStockLine,
  reason: CommitLineReason,
  committed: number,
  itemId: string | null,
): CommitLineOutcome {
  const replay = reason === "already_committed";
  return {
    lineRef: line.lineRef,
    productId: line.productId,
    variantId: line.variantId ?? null,
    requested: line.quantity,
    committed,
    uncommitted: replay ? 0 : line.quantity - committed,
    reason,
    itemId,
  };
}

/**
 * The variant the ledger row records, even through a legacy product-level row: the group's common line variant, else
 * the order's sole identity for the product, else the row's own variant.
 */
function effectiveVariant(
  group: readonly ResolvedLine[],
  identities: readonly OrderLineIdentity[] | undefined,
  facts: CommitRowFacts,
): string | null {
  const variants = new Set(group.map((member) => member.line.variantId));
  const [common] = [...variants];
  if (variants.size === 1 && common !== undefined) return common;
  if (variants.size === 1) {
    const [first] = group;
    const own = (identities ?? []).filter(
      (identity) => identity.productId === first?.line.productId,
    );
    const [identity] = own;
    if (own.length === 1 && identity?.variantId != null) return identity.variantId;
  }
  return facts.variantRef;
}
