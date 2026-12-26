import { UnexpectedError } from "@platform/utils";
import { type CustomDiscount, customDiscountOf, isCustomDiscountTerms } from "./custom-discount";
import type { OrderItem } from "./order-item";
import { isOrderRefundUuid } from "./order-refund-record";
import { baseLineDiscounts } from "./refund-quote";
import type { OrderTotalsSnapshot } from "./value-objects/order-totals-snapshot";

export const ORDER_EDIT_REASON_MAX = 500;

export interface OrderEditSnapshotLine {
  readonly orderItemId: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  readonly discountMinor: number;
}

/** The lines and totals of an order at one moment. */
export interface OrderEditSnapshot {
  readonly lines: readonly OrderEditSnapshotLine[];
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly shippingMinor: number;
  readonly shippingDiscountMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly totalMinor: number;
  readonly currency: string;
  /** Wave 3b-4b: the custom discount inside `discountMinor`. Absent on older rows, which reads as `null`. */
  readonly customDiscount?: CustomDiscount | null;
}

/** Who edited an order, when, why, and what it was before and after (wave 3b-4a). One per attempt. */
export interface OrderEdit {
  /** The client's attempt id: a repeat of it gets the same answer. */
  readonly attemptId: string;
  readonly orderId: string;
  readonly actorId: string;
  /** A staff reason. Never shown or mailed to the customer. */
  readonly reason: string | null;
  readonly before: OrderEditSnapshot;
  readonly after: OrderEditSnapshot;
  readonly createdAt: Date;
}

export function orderEditSnapshot(
  items: readonly OrderItem[],
  totals: OrderTotalsSnapshot,
): OrderEditSnapshot {
  const discounts = baseLineDiscounts(
    items.map((item) => ({
      orderItemId: item.id.toString(),
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      discountMinor: item.discountMinor,
    })),
    totals.discountMinor,
  );
  return {
    lines: items.map((item) => ({
      orderItemId: item.id.toString(),
      productRef: item.snapshot.productId,
      variantRef: item.snapshot.variantRef ?? null,
      name: item.snapshot.name,
      variantTitle: item.snapshot.variantTitle ?? null,
      sku: item.snapshot.sku ?? null,
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      discountMinor: discounts.get(item.id.toString()) ?? 0,
    })),
    subtotalMinor: totals.subtotalMinor,
    discountMinor: totals.discountMinor,
    shippingMinor: totals.shippingMinor,
    shippingDiscountMinor: totals.shippingDiscountMinor,
    taxMinor: totals.taxMinor,
    taxIncluded: totals.taxIncluded,
    totalMinor: totals.totalMinor,
    currency: totals.currency,
    customDiscount: customDiscountOf({ items, totals }),
  };
}

function corrupt(what: string): never {
  throw new UnexpectedError(`Corrupt order edit: invalid ${what}`);
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) corrupt("object");
  return value as Record<string, unknown>;
}
function amount(from: Record<string, unknown>, key: string, least = 0): number {
  const value = from[key];
  return Number.isSafeInteger(value) && (value as number) >= least
    ? (value as number)
    : corrupt(key);
}
function text(from: Record<string, unknown>, key: string): string {
  const value = from[key];
  return typeof value === "string" && value.length > 0 ? value : corrupt(key);
}
function textOrNull(from: Record<string, unknown>, key: string): string | null {
  const value = from[key];
  return value === null || typeof value === "string" ? value : corrupt(key);
}

function parseLine(value: unknown): OrderEditSnapshotLine {
  const line = record(value);
  return {
    orderItemId: text(line, "orderItemId"),
    productRef: text(line, "productRef"),
    variantRef: textOrNull(line, "variantRef"),
    name: text(line, "name"),
    variantTitle: textOrNull(line, "variantTitle"),
    sku: textOrNull(line, "sku"),
    unitPriceMinor: amount(line, "unitPriceMinor"),
    quantity: amount(line, "quantity", 1),
    discountMinor: amount(line, "discountMinor"),
  };
}

function parseCustomDiscount(value: unknown): CustomDiscount | null {
  if (value === undefined || value === null) return null;
  const from = record(value);
  if (!isCustomDiscountTerms(from)) corrupt("customDiscount");
  const { valueType, value: amountOrPercent, reason } = from;
  return {
    valueType,
    value: amountOrPercent,
    reason,
    amountMinor: amount(from, "amountMinor", 1),
  };
}

/** A stored snapshot; throws when it is not whole, so that a corrupt row is never read as "no edit". */
export function parseOrderEditSnapshot(value: unknown): OrderEditSnapshot {
  const from = record(value);
  const { lines, taxIncluded } = from;
  if (!Array.isArray(lines) || lines.length === 0) corrupt("lines");
  if (typeof taxIncluded !== "boolean") corrupt("taxIncluded");
  return {
    lines: lines.map(parseLine),
    subtotalMinor: amount(from, "subtotalMinor"),
    discountMinor: amount(from, "discountMinor"),
    shippingMinor: amount(from, "shippingMinor"),
    shippingDiscountMinor: amount(from, "shippingDiscountMinor"),
    taxMinor: amount(from, "taxMinor"),
    taxIncluded,
    totalMinor: amount(from, "totalMinor"),
    currency: text(from, "currency"),
    customDiscount: parseCustomDiscount(from["customDiscount"]),
  };
}

/** Throws on a row the table would refuse, or one that could not be read back. */
export function assertNewOrderEdit(row: OrderEdit): void {
  const { reason } = row;
  if (
    !isOrderRefundUuid(row.attemptId) ||
    !isOrderRefundUuid(row.orderId) ||
    row.actorId.trim().length === 0 ||
    (reason !== null && (reason.length === 0 || reason.length > ORDER_EDIT_REASON_MAX))
  ) {
    throw new Error("Invalid order edit");
  }
  parseOrderEditSnapshot(row.before);
  parseOrderEditSnapshot(row.after);
}
