import type { FulfillmentOrder } from "./fulfillment-order";

/**
 * Wave 3b-1b-2 — the ONE pure module that owns quantity truth for partial fulfilment (contract C1).
 * Create validation, batch readers, Bosta eligibility, bulk Fulfill and the web DTO all consume
 * this module; nothing else may recompute remaining/shipped units. Pure: no I/O, no clock.
 *
 * The owner counts SQL (`morbeh-migrations/w3b1b2/01_owner_counts.sql`) mirrors the status table,
 * the legacy resolution and the exactness rule below — keep the two in step (parity fixtures).
 */

/** How one fulfilment consumes order quantity. */
export const CONSUMPTION_CLASSES = [
  "delivered",
  "shipped",
  "allocated",
  "released",
  "unknown",
] as const;
export type ConsumptionClass = (typeof CONSUMPTION_CLASSES)[number];

export type QuantityWarningCode =
  | "LEGACY_ITEM_AMBIGUOUS"
  | "LEGACY_ITEM_ORPHAN"
  | "ITEM_REF_MISMATCH"
  | "DUPLICATE_LINE_ENTRIES"
  | "OVER_ALLOCATED"
  | "OVER_SHIPPED"
  | "UNKNOWN_FULFILMENT_STATUS"
  | "DISPATCH_MARKER_ON_NONSHIPPED_STATUS"
  | "INVALID_ITEM_QUANTITY";

/**
 * Every warning code invalidates exactness (Sol 2 #3: one explicit classification, mirrored by the
 * owner SQL's `accounting_ok`). An order with ANY warning is never `fulfilled`/`delivered`.
 */
export const EXACTNESS_INVALIDATING_WARNINGS: readonly QuantityWarningCode[] = [
  "LEGACY_ITEM_AMBIGUOUS",
  "LEGACY_ITEM_ORPHAN",
  "ITEM_REF_MISMATCH",
  "DUPLICATE_LINE_ENTRIES",
  "OVER_ALLOCATED",
  "OVER_SHIPPED",
  "UNKNOWN_FULFILMENT_STATUS",
  "DISPATCH_MARKER_ON_NONSHIPPED_STATUS",
  "INVALID_ITEM_QUANTITY",
];

/** Largest quantity the accounting treats as valid (JS-safe integer; mirrored by the owner SQL). */
export const MAX_ACCOUNTING_QUANTITY = Number.MAX_SAFE_INTEGER;

export interface QuantityOrderLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}

export interface QuantityItem {
  readonly productRef: string;
  readonly quantity: number;
  readonly orderItemRef?: string | undefined;
  readonly variantRef?: string | undefined;
}

/** Everything the accounting reads of a fulfilment (status is a plain string: unknown values must not crash). */
export interface QuantityFulfilment {
  readonly id: string;
  readonly status: string;
  readonly items: readonly QuantityItem[];
  readonly dispatchedAt?: Date | undefined;
  readonly deliveredAt?: Date | undefined;
  readonly trackingNumber?: string | undefined;
}

/** The only bridge from the aggregate: nothing else hand-builds a {@link QuantityFulfilment}. */
export function quantityFulfilmentOf(order: FulfillmentOrder): QuantityFulfilment {
  return {
    id: order.id.toString(),
    status: order.status.value,
    items: order.items.map((item) => ({
      productRef: item.productRef.value,
      quantity: item.quantity,
      ...(item.orderItemRef === undefined ? {} : { orderItemRef: item.orderItemRef }),
      ...(item.variantRef === undefined ? {} : { variantRef: item.variantRef }),
    })),
    dispatchedAt: order.dispatchedAt,
    deliveredAt: order.deliveredAt,
    trackingNumber: order.trackingNumber?.value,
  };
}

const SHIPPED_STATUSES: ReadonlySet<string> = new Set([
  "shipment_dispatched",
  "in_transit",
  "out_for_delivery",
  "delivery_failed",
  "returned",
]);
const ALLOCATED_STATUSES: ReadonlySet<string> = new Set([
  "created",
  "reservation_requested",
  "confirmed",
  "failed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
  "shipment_created",
  "tracking_assigned",
]);

/**
 * The classification of ONE fulfilment on its own. First match wins: delivered status;
 * post-dispatch statuses; dispatch marker (any other status — warned unless `closed`);
 * closed with legacy evidence (shipped, never delivered); cancelled / closed-without-evidence
 * released; pre-dispatch allocated (INCLUDING `failed`); else unknown.
 */
export function classifyFulfilment(fulfilment: QuantityFulfilment): {
  readonly class: ConsumptionClass;
  readonly warnings: readonly QuantityWarningCode[];
} {
  const { status } = fulfilment;
  if (status === "delivered") return { class: "delivered", warnings: [] };
  if (SHIPPED_STATUSES.has(status)) return { class: "shipped", warnings: [] };
  if (fulfilment.dispatchedAt !== undefined) {
    // `closed` after a dispatch is legitimate; any other status carrying the marker is an anomaly.
    return {
      class: "shipped",
      warnings: status === "closed" ? [] : ["DISPATCH_MARKER_ON_NONSHIPPED_STATUS"],
    };
  }
  if (status === "closed") {
    const evidence =
      fulfilment.deliveredAt !== undefined || fulfilment.trackingNumber !== undefined;
    return { class: evidence ? "shipped" : "released", warnings: [] };
  }
  if (status === "cancelled") return { class: "released", warnings: [] };
  if (ALLOCATED_STATUSES.has(status)) return { class: "allocated", warnings: [] };
  return { class: "unknown", warnings: ["UNKNOWN_FULFILMENT_STATUS"] };
}

export interface QuantityWarning {
  readonly code: QuantityWarningCode;
  readonly fulfillmentId?: string;
  readonly orderItemRef?: string;
  readonly productRef?: string;
}

export interface LineQuantities {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly orderedUnits: number;
  /** shipped + allocated-not-shipped. `null` = UNKNOWN (blocked legacy product). Never clamped. */
  readonly allocatedUnits: number | null;
  /** allocated − shipped (existing unshipped work). null when unknown. */
  readonly allocatedUnshippedUnits: number | null;
  readonly shippedUnits: number | null;
  /** Units in fulfilments whose CURRENT status is `delivered`. */
  readonly deliveredUnits: number | null;
  /** max(0, ordered − allocated); null when unknown; 0 on an over-allocated line. */
  readonly remainingToAllocate: number | null;
  /** anomalous = over-allocated/over-shipped (counts exact, allocation refused). */
  readonly state: "exact" | "unknown" | "anomalous";
}

export interface OrderQuantityTotals {
  readonly orderedUnits: number;
  readonly allocatedUnits: number | null;
  readonly allocatedUnshippedUnits: number | null;
  readonly shippedUnits: number | null;
  readonly deliveredUnits: number | null;
  readonly remainingToAllocate: number | null;
  /** Σ remainingToAllocate over lines whose state is not "unknown". */
  readonly knownRemainingToAllocate: number;
}

export interface OrderQuantities {
  readonly lines: readonly LineQuantities[];
  readonly totals: OrderQuantityTotals;
  /** true ⇔ no line is unknown/anomalous and there is no warning. Gate for `fulfilled`/`delivered`. */
  readonly exact: boolean;
  /** productRefs whose consuming legacy items cannot be attributed (every line of these is unknown). */
  readonly blockedProductRefs: readonly string[];
  readonly warnings: readonly QuantityWarning[];
  readonly perFulfilment: ReadonlyMap<string, { readonly class: ConsumptionClass }>;
  /** ids with class delivered|shipped|allocated|unknown (quantity-consuming), input order. */
  readonly consumingIds: readonly string[];
  /** consuming ids that are NOT shipped (pre-dispatch work incl. `failed`, plus `unknown`). */
  readonly allocatedIds: readonly string[];
  /** ids with class delivered|shipped. */
  readonly shippedIds: readonly string[];
  /**
   * Σ valid item quantities of shipped/delivered-class fulfilments regardless of attribution, and
   * of allocated/unknown-class ones. Only drives the conservative status of non-exact data.
   */
  readonly signals: { readonly shippedUnits: number; readonly allocatedUnits: number };
}

function validQuantity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_ACCOUNTING_QUANTITY
  );
}

function normaliseRef(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

type Resolution = "ok" | "orphan" | "ambiguous" | "mismatched";

interface ResolvedEntry {
  readonly fulfillmentId: string;
  readonly cls: ConsumptionClass;
  readonly productRef: string;
  readonly itemRef: string | undefined;
  /** Valid positive integer quantity, else null (counted as a warning, never subtracted). */
  readonly quantity: number | null;
  readonly resolution: Resolution;
  readonly lineRef: string | null;
  /** Product of the cited order line when the stored ref names a line that disagrees (mismatch). */
  readonly mismatchedLineProduct: string | null;
}

function resolveEntry(
  lines: readonly QuantityOrderLine[],
  item: QuantityItem,
  fulfilment: QuantityFulfilment,
  cls: ConsumptionClass,
): ResolvedEntry {
  const itemRef = normaliseRef(item.orderItemRef);
  const variantRef = normaliseRef(item.variantRef);
  const base = {
    fulfillmentId: fulfilment.id,
    cls,
    productRef: item.productRef,
    itemRef,
    quantity: validQuantity(item.quantity) ? item.quantity : null,
  };
  if (itemRef !== undefined) {
    const line = lines.find((candidate) => candidate.orderItemRef === itemRef);
    if (line === undefined) {
      return { ...base, resolution: "orphan", lineRef: null, mismatchedLineProduct: null };
    }
    if (
      line.productRef !== item.productRef ||
      (variantRef !== undefined && variantRef !== line.variantRef)
    ) {
      return {
        ...base,
        resolution: "mismatched",
        lineRef: null,
        mismatchedLineProduct: line.productRef,
      };
    }
    return { ...base, resolution: "ok", lineRef: line.orderItemRef, mismatchedLineProduct: null };
  }
  // A missing variant is NOT "variant null": it considers ALL lines of that product.
  const candidates = lines.filter(
    (line) =>
      line.productRef === item.productRef &&
      (variantRef === undefined || line.variantRef === variantRef),
  );
  const [only] = candidates;
  if (candidates.length === 1 && only !== undefined) {
    return { ...base, resolution: "ok", lineRef: only.orderItemRef, mismatchedLineProduct: null };
  }
  return {
    ...base,
    resolution: candidates.length === 0 ? "orphan" : "ambiguous",
    lineRef: null,
    mismatchedLineProduct: null,
  };
}

function resolveEntries(
  lines: readonly QuantityOrderLine[],
  fulfilments: readonly QuantityFulfilment[],
): {
  readonly entries: readonly ResolvedEntry[];
  readonly classes: ReadonlyMap<string, ConsumptionClass>;
  readonly classWarnings: readonly QuantityWarning[];
} {
  const entries: ResolvedEntry[] = [];
  const classes = new Map<string, ConsumptionClass>();
  const classWarnings: QuantityWarning[] = [];
  for (const fulfilment of fulfilments) {
    const { class: cls, warnings } = classifyFulfilment(fulfilment);
    classes.set(fulfilment.id, cls);
    for (const code of warnings) classWarnings.push({ code, fulfillmentId: fulfilment.id });
    // Released (cancelled / closed-without-evidence) items are ignored by resolution.
    if (cls === "released") continue;
    for (const item of fulfilment.items) entries.push(resolveEntry(lines, item, fulfilment, cls));
  }
  return { entries, classes, classWarnings };
}

const WARNING_BY_RESOLUTION: Readonly<Record<Exclude<Resolution, "ok">, QuantityWarningCode>> = {
  orphan: "LEGACY_ITEM_ORPHAN",
  ambiguous: "LEGACY_ITEM_AMBIGUOUS",
  mismatched: "ITEM_REF_MISMATCH",
};

/** The accounting of one order: every line's allocated/shipped/delivered/remaining units, never clamped. */
export function computeOrderQuantities(
  lines: readonly QuantityOrderLine[],
  fulfilments: readonly QuantityFulfilment[],
): OrderQuantities {
  const { entries, classes, classWarnings } = resolveEntries(lines, fulfilments);
  const warnings: QuantityWarning[] = [...classWarnings];

  const blocked = new Set<string>();
  for (const entry of entries) {
    const itemRefPart = entry.itemRef === undefined ? {} : { orderItemRef: entry.itemRef };
    if (entry.quantity === null) {
      warnings.push({
        code: "INVALID_ITEM_QUANTITY",
        fulfillmentId: entry.fulfillmentId,
        productRef: entry.productRef,
        ...itemRefPart,
      });
    }
    if (entry.resolution === "ok") continue;
    blocked.add(entry.productRef);
    if (entry.mismatchedLineProduct !== null) blocked.add(entry.mismatchedLineProduct);
    warnings.push({
      code: WARNING_BY_RESOLUTION[entry.resolution],
      fulfillmentId: entry.fulfillmentId,
      productRef: entry.productRef,
      ...itemRefPart,
    });
  }

  // Duplicate entries inside ONE fulfilment that resolve to the same line: summed, never dropped.
  const seen = new Map<string, number>();
  for (const entry of entries) {
    if (entry.resolution !== "ok" || entry.lineRef === null) continue;
    const key = JSON.stringify([entry.fulfillmentId, entry.lineRef]);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) {
      warnings.push({
        code: "DUPLICATE_LINE_ENTRIES",
        fulfillmentId: entry.fulfillmentId,
        orderItemRef: entry.lineRef,
        productRef: entry.productRef,
      });
    }
  }

  const lineQuantities: LineQuantities[] = lines.map((line) => {
    if (blocked.has(line.productRef)) {
      return {
        orderItemRef: line.orderItemRef,
        productRef: line.productRef,
        variantRef: line.variantRef,
        orderedUnits: line.quantity,
        allocatedUnits: null,
        allocatedUnshippedUnits: null,
        shippedUnits: null,
        deliveredUnits: null,
        remainingToAllocate: null,
        state: "unknown",
      };
    }
    let shipped = 0;
    let delivered = 0;
    let unshipped = 0;
    for (const entry of entries) {
      if (
        entry.resolution !== "ok" ||
        entry.lineRef !== line.orderItemRef ||
        entry.quantity === null
      ) {
        continue;
      }
      if (entry.cls === "delivered") {
        shipped += entry.quantity;
        delivered += entry.quantity;
      } else if (entry.cls === "shipped") {
        shipped += entry.quantity;
      } else {
        unshipped += entry.quantity;
      }
    }
    const allocated = shipped + unshipped;
    const overAllocated = allocated > line.quantity;
    const overShipped = shipped > line.quantity;
    const where = { orderItemRef: line.orderItemRef, productRef: line.productRef };
    if (overAllocated) warnings.push({ code: "OVER_ALLOCATED", ...where });
    if (overShipped) warnings.push({ code: "OVER_SHIPPED", ...where });
    return {
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: line.variantRef,
      orderedUnits: line.quantity,
      allocatedUnits: allocated,
      allocatedUnshippedUnits: unshipped,
      shippedUnits: shipped,
      deliveredUnits: delivered,
      remainingToAllocate: Math.max(0, line.quantity - allocated),
      state: overAllocated || overShipped ? "anomalous" : "exact",
    };
  });

  const anyUnknown = lineQuantities.some((line) => line.state === "unknown");
  const sum = (pick: (line: LineQuantities) => number | null): number | null =>
    anyUnknown ? null : lineQuantities.reduce((total, line) => total + (pick(line) ?? 0), 0);
  const totals: OrderQuantityTotals = {
    orderedUnits: lineQuantities.reduce((total, line) => total + line.orderedUnits, 0),
    allocatedUnits: sum((line) => line.allocatedUnits),
    allocatedUnshippedUnits: sum((line) => line.allocatedUnshippedUnits),
    shippedUnits: sum((line) => line.shippedUnits),
    deliveredUnits: sum((line) => line.deliveredUnits),
    remainingToAllocate: sum((line) => line.remainingToAllocate),
    knownRemainingToAllocate: lineQuantities.reduce(
      (total, line) => total + (line.state === "unknown" ? 0 : (line.remainingToAllocate ?? 0)),
      0,
    ),
  };

  const perFulfilment = new Map<string, { readonly class: ConsumptionClass }>();
  const consumingIds: string[] = [];
  const allocatedIds: string[] = [];
  const shippedIds: string[] = [];
  for (const fulfilment of fulfilments) {
    const cls = classes.get(fulfilment.id) ?? "unknown";
    perFulfilment.set(fulfilment.id, { class: cls });
    if (cls === "released") continue;
    consumingIds.push(fulfilment.id);
    if (cls === "delivered" || cls === "shipped") shippedIds.push(fulfilment.id);
    else allocatedIds.push(fulfilment.id);
  }

  let signalShipped = 0;
  let signalAllocated = 0;
  for (const entry of entries) {
    if (entry.quantity === null) continue;
    if (entry.cls === "delivered" || entry.cls === "shipped") signalShipped += entry.quantity;
    else signalAllocated += entry.quantity;
  }

  return {
    lines: lineQuantities,
    totals,
    exact: warnings.length === 0 && lineQuantities.every((line) => line.state === "exact"),
    blockedProductRefs: [...blocked],
    warnings,
    perFulfilment,
    consumingIds,
    allocatedIds,
    shippedIds,
    signals: { shippedUnits: signalShipped, allocatedUnits: signalAllocated },
  };
}

export type AggregateFulfilmentStatus =
  "unfulfilled" | "in_progress" | "partially_fulfilled" | "fulfilled" | "delivered";

/** The order's aggregate fulfilment status. Never fabricates completion from unknown/corrupt data. */
export function deriveAggregateStatus(q: OrderQuantities): AggregateFulfilmentStatus {
  if (q.exact && q.lines.length > 0 && q.totals.orderedUnits > 0) {
    if (q.lines.every((line) => line.deliveredUnits === line.orderedUnits)) return "delivered";
    if (q.lines.every((line) => (line.shippedUnits ?? 0) >= line.orderedUnits)) return "fulfilled";
    if ((q.totals.shippedUnits ?? 0) > 0) return "partially_fulfilled";
    if ((q.totals.allocatedUnits ?? 0) > 0) return "in_progress";
    return "unfulfilled";
  }
  // Not exact: never fulfilled/delivered. The warnings travel with the status.
  if (q.signals.shippedUnits > 0) return "partially_fulfilled";
  if (q.signals.allocatedUnits > 0) return "in_progress";
  return "unfulfilled";
}

/** One canonical line of a NEW request: one entry per order line, quantity = the SUM of duplicates. */
export interface CanonicalRequestLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  /** The ORDER's variant, persisted on the item. */
  readonly variantRef: string | null;
  readonly quantity: number;
}

export interface RequestItemInput {
  readonly productRef: string;
  readonly quantity: number;
  readonly orderItemRef?: string | undefined;
  readonly variantRef?: string | undefined;
}

export interface RequestFieldError {
  readonly field: string;
  readonly message: string;
}

/**
 * Resolves every NEW item against the tenant order (even a ref-less one from an old client):
 * exactly one candidate line, the order's own variant persisted, duplicate entries of one line
 * summed in first-occurrence order. Field-error wording reuses the pre-3b-1b-2 messages.
 */
export function canonicaliseRequest(
  lines: readonly QuantityOrderLine[],
  items: readonly RequestItemInput[],
):
  | { readonly ok: true; readonly lines: readonly CanonicalRequestLine[] }
  | { readonly ok: false; readonly errors: readonly RequestFieldError[] } {
  const errors: RequestFieldError[] = [];
  const order: string[] = [];
  const totals = new Map<string, CanonicalRequestLine>();

  items.forEach((item, index) => {
    const prefix = `items[${index}]`;
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      errors.push({ field: `${prefix}.quantity`, message: "must be a positive integer" });
      return;
    }
    const orderItemRef = normaliseRef(item.orderItemRef);
    const variantRef = normaliseRef(item.variantRef);
    let line: QuantityOrderLine | undefined;
    if (orderItemRef !== undefined) {
      line = lines.find((candidate) => candidate.orderItemRef === orderItemRef);
      if (line === undefined) {
        errors.push({
          field: `${prefix}.orderItemRef`,
          message: "does not match a line of this order",
        });
        return;
      }
      if (line.productRef !== item.productRef) {
        errors.push({
          field: `${prefix}.productRef`,
          message: "does not match the product of this order line",
        });
        return;
      }
      if (variantRef !== undefined && variantRef !== line.variantRef) {
        errors.push({
          field: `${prefix}.variantRef`,
          message: "does not match the variant of this order line",
        });
        return;
      }
    } else {
      const candidates = lines.filter(
        (candidate) =>
          candidate.productRef === item.productRef &&
          (variantRef === undefined || candidate.variantRef === variantRef),
      );
      const [only] = candidates;
      if (candidates.length !== 1 || only === undefined) {
        errors.push({
          field: variantRef === undefined ? `${prefix}.productRef` : `${prefix}.variantRef`,
          message:
            candidates.length === 0
              ? "does not match a line of this order"
              : "matches more than one line of this order; send orderItemRef",
        });
        return;
      }
      line = only;
    }
    const quantity = (totals.get(line.orderItemRef)?.quantity ?? 0) + item.quantity;
    if (!Number.isSafeInteger(quantity)) {
      errors.push({ field: `${prefix}.quantity`, message: "is too large" });
      return;
    }
    if (!totals.has(line.orderItemRef)) order.push(line.orderItemRef);
    totals.set(line.orderItemRef, {
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: line.variantRef,
      quantity,
    });
  });

  if (errors.length > 0) return { ok: false, errors };
  const canonical: CanonicalRequestLine[] = [];
  for (const ref of order) {
    const line = totals.get(ref);
    if (line !== undefined) canonical.push(line);
  }
  return { ok: true, lines: canonical };
}

export type AllocationRefusalCode =
  "OVER_FULFILLMENT" | "LEGACY_FULFILMENT_AMBIGUOUS" | "PARTIAL_FULFILLMENT_DISABLED";

export interface AllocationRefusal {
  readonly code: AllocationRefusalCode;
  /** Merchant-safe, no ids. */
  readonly text: string;
  readonly lines: readonly {
    readonly orderItemRef: string;
    readonly requested: number;
    readonly remaining: number | null;
  }[];
}

const REFUSAL_TEXT: Readonly<Record<AllocationRefusalCode, string>> = {
  OVER_FULFILLMENT: "The quantities exceed what is left to fulfil on this order",
  LEGACY_FULFILMENT_AMBIGUOUS:
    "An earlier fulfilment of this product cannot be matched to an order line; resolve it first",
  PARTIAL_FULFILLMENT_DISABLED:
    "Partial fulfilment is not enabled yet and this order already has a fulfilment",
};

/**
 * Whether `request` may be persisted (`null`). The order of checks is part of the contract:
 * blocked product → LEGACY_FULFILMENT_AMBIGUOUS; capacity (anomalous line or requested > remaining)
 * → OVER_FULFILLMENT; only then the flag-off second-consuming rule → PARTIAL_FULFILLMENT_DISABLED.
 * Capacity precedes the flag so an old whole-order POST that no longer fits gets the honest
 * OVER_FULFILLMENT.
 */
export function checkAllocation(
  q: OrderQuantities,
  request: readonly CanonicalRequestLine[],
  options: { readonly partialEnabled: boolean },
): AllocationRefusal | null {
  const lineOf = (ref: string): LineQuantities | undefined =>
    q.lines.find((line) => line.orderItemRef === ref);
  const refuse = (code: AllocationRefusalCode): AllocationRefusal => ({
    code,
    text: REFUSAL_TEXT[code],
    lines: request.map((line) => ({
      orderItemRef: line.orderItemRef,
      requested: line.quantity,
      remaining: lineOf(line.orderItemRef)?.remainingToAllocate ?? null,
    })),
  });

  if (request.some((line) => lineOf(line.orderItemRef)?.state === "unknown")) {
    return refuse("LEGACY_FULFILMENT_AMBIGUOUS");
  }
  const overCapacity = request.some((line) => {
    const known = lineOf(line.orderItemRef);
    return (
      known === undefined ||
      known.state !== "exact" ||
      line.quantity > (known.remainingToAllocate ?? 0)
    );
  });
  if (overCapacity) return refuse("OVER_FULFILLMENT");
  if (!options.partialEnabled && q.consumingIds.length > 0) {
    return refuse("PARTIAL_FULFILLMENT_DISABLED");
  }
  return null;
}

export type CreateRefusalReason =
  | "ORDER_NOT_OPEN"
  | "NOTHING_REMAINING"
  | "LEGACY_FULFILMENT_AMBIGUOUS"
  | "PARTIAL_FULFILLMENT_DISABLED";

export interface CreateAvailability {
  readonly allowed: boolean;
  readonly reason: CreateRefusalReason | null;
}

/** Drives the UI button and bulk; the API re-checks under the lock. Refund state is not an accounting fact. */
export function createAvailability(
  q: OrderQuantities,
  context: { readonly orderOpen: boolean; readonly partialEnabled: boolean },
): CreateAvailability {
  const refuse = (reason: CreateRefusalReason): CreateAvailability => ({ allowed: false, reason });
  if (!context.orderOpen) return refuse("ORDER_NOT_OPEN");
  if (q.totals.knownRemainingToAllocate === 0) {
    return refuse(
      q.blockedProductRefs.length > 0 ? "LEGACY_FULFILMENT_AMBIGUOUS" : "NOTHING_REMAINING",
    );
  }
  if (!context.partialEnabled && q.consumingIds.length > 0) {
    return refuse("PARTIAL_FULFILLMENT_DISABLED");
  }
  return { allowed: true, reason: null };
}

export type CarrierRefusalReason =
  | "ORDER_NOT_OPEN"
  | "CARRIER_PARTIAL_UNSUPPORTED"
  | "LEGACY_FULFILMENT_AMBIGUOUS"
  | "NOTHING_REMAINING";

export interface CarrierAvailability {
  readonly allowed: boolean;
  readonly reason: CarrierRefusalReason | null;
  /** The ONE consuming whole-order target; null when none exists yet (a full one will be created) or refused. */
  readonly targetFulfillmentId: string | null;
  readonly createsTarget: boolean;
}

/**
 * Bosta eligibility: order open, data exact, ZERO shipped units, and either no consuming
 * fulfilment (a full target will be created) or exactly ONE consuming fulfilment whose canonical
 * per-line quantities equal the ENTIRE order and whose status is a carrier-capable pre-dispatch
 * one. "Covers all remaining" is deliberately not the rule.
 */
export function carrierAvailability(
  q: OrderQuantities,
  lines: readonly QuantityOrderLine[],
  fulfilments: readonly QuantityFulfilment[],
  context: { readonly orderOpen: boolean },
): CarrierAvailability {
  const refuse = (reason: CarrierRefusalReason): CarrierAvailability => ({
    allowed: false,
    reason,
    targetFulfillmentId: null,
    createsTarget: false,
  });
  if (!context.orderOpen) return refuse("ORDER_NOT_OPEN");
  if (lines.length === 0 || q.totals.orderedUnits === 0) return refuse("NOTHING_REMAINING");
  if (!q.exact) return refuse("LEGACY_FULFILMENT_AMBIGUOUS");
  if (q.shippedIds.length > 0 || q.consumingIds.length > 1) {
    return refuse("CARRIER_PARTIAL_UNSUPPORTED");
  }
  const [only] = q.consumingIds;
  if (only === undefined) {
    return { allowed: true, reason: null, targetFulfillmentId: null, createsTarget: true };
  }
  const target = fulfilments.find((fulfilment) => fulfilment.id === only);
  if (target === undefined || !ALLOCATED_STATUSES.has(target.status)) {
    return refuse("CARRIER_PARTIAL_UNSUPPORTED");
  }
  const perLine = new Map<string, number>();
  for (const entry of resolveEntries(lines, [target]).entries) {
    if (entry.lineRef === null || entry.quantity === null) {
      return refuse("CARRIER_PARTIAL_UNSUPPORTED");
    }
    perLine.set(entry.lineRef, (perLine.get(entry.lineRef) ?? 0) + entry.quantity);
  }
  const whole =
    perLine.size === lines.length &&
    lines.every((line) => perLine.get(line.orderItemRef) === line.quantity);
  if (!whole) return refuse("CARRIER_PARTIAL_UNSUPPORTED");
  return { allowed: true, reason: null, targetFulfillmentId: only, createsTarget: false };
}

/** Full-quantity request for every line (the Bosta full target). */
export function wholeOrderRequest(
  lines: readonly QuantityOrderLine[],
): readonly CanonicalRequestLine[] {
  return lines.map((line) => ({
    orderItemRef: line.orderItemRef,
    productRef: line.productRef,
    variantRef: line.variantRef,
    quantity: line.quantity,
  }));
}

/** Positive `remainingToAllocate` of every exact line (bulk "Fulfill"; never a blocked/anomalous line). */
export function remainingRequest(q: OrderQuantities): readonly CanonicalRequestLine[] {
  const request: CanonicalRequestLine[] = [];
  for (const line of q.lines) {
    if (line.state !== "exact" || line.remainingToAllocate === null) continue;
    if (line.remainingToAllocate <= 0) continue;
    request.push({
      orderItemRef: line.orderItemRef,
      productRef: line.productRef,
      variantRef: line.variantRef,
      quantity: line.remainingToAllocate,
    });
  }
  return request;
}
