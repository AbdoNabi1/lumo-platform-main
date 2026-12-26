import { UniqueEntityId } from "@platform/domain";
import { MAX_DRAFT_AMOUNT_MINOR, MAX_DRAFT_DISCOUNT_REASON_LENGTH } from "./draft-order";
import type { Order } from "./order";
import { OrderItem } from "./order-item";
import { characterCount } from "./order-tags";
import { recordedLineDiscounts, shareByWeight } from "./refund-quote";
import type { OrderDiscountLine } from "./value-objects/order-totals-snapshot";

/**
 * Wave 3b-4b: the ONE discount staff give by hand on an edited order. It comes off what is left to pay for the goods,
 * after the discounts the order keeps, and never off shipping. Its rule is kept with its entry of the order's
 * discounts, so that every later edit works it out again.
 */
export interface CustomDiscountTerms {
  readonly valueType: "fixed" | "percentage";
  /** Minor units (fixed) or a whole percentage. */
  readonly value: number;
  /** Shown as the entry's title; `null` = the fallback title. */
  readonly reason: string | null;
}

export interface CustomDiscount extends CustomDiscountTerms {
  readonly amountMinor: number;
}

/** A custom discount on an order: `lines` is its share of each line's discount, by order line id. */
export interface AppliedCustomDiscount extends CustomDiscount {
  readonly lines: Readonly<Record<string, number>>;
}

const MAX_PERCENTAGE = 100;

/** The one rule the terms of a request, of a stored entry and of a stored edit obey. */
export function isCustomDiscountTerms(terms: unknown): terms is CustomDiscountTerms {
  if (typeof terms !== "object" || terms === null) return false;
  const { valueType, value, reason } = terms as Record<string, unknown>;
  const most =
    valueType === "fixed"
      ? MAX_DRAFT_AMOUNT_MINOR
      : valueType === "percentage"
        ? MAX_PERCENTAGE
        : 0;
  return (
    Number.isInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= most &&
    (reason === null ||
      (typeof reason === "string" &&
        reason.length > 0 &&
        reason === reason.trim() &&
        characterCount(reason) <= MAX_DRAFT_DISCOUNT_REASON_LENGTH))
  );
}

export const sameCustomDiscountTerms = (
  a: CustomDiscountTerms | null,
  b: CustomDiscountTerms | null,
): boolean =>
  a === null || b === null
    ? a === b
    : a.valueType === b.valueType && a.value === b.value && a.reason === b.reason;

/** What the terms take off `baseMinor`, never more than it. */
export const customDiscountAmount = (terms: CustomDiscountTerms, baseMinor: number): number =>
  terms.valueType === "percentage"
    ? Math.round((baseMinor * terms.value) / MAX_PERCENTAGE)
    : Math.min(terms.value, baseMinor);

/**
 * The entry of the order's custom discount and what it says, only while it still fits the order: exactly one entry is
 * marked, its terms are valid, and its shares are of lines of the order, within their recorded discounts, adding up to
 * the entry. Anything else (code that does not know the marker edited the order) leaves an ordinary kept discount.
 */
export function customDiscountEntry(
  order: Pick<Order, "items" | "totals">,
): { readonly entry: OrderDiscountLine; readonly discount: AppliedCustomDiscount } | null {
  const { items, totals } = order;
  if (totals === undefined) return null;
  const [entry, ...others] = totals.discounts.filter((one) => one.custom !== undefined);
  if (entry === undefined || others.length > 0) return null;
  const custom: unknown = entry.custom;
  if (!isCustomDiscountTerms(custom)) return null;
  const { lines } = custom as { readonly lines?: unknown };
  if (typeof lines !== "object" || lines === null) return null;
  const recorded = items.map((item) => ({
    unitPriceMinor: item.snapshot.unitPrice.amountMinor,
    quantity: item.quantity,
    discountMinor: item.discountMinor,
  }));
  if (recordedLineDiscounts(recorded, totals.discountMinor) === null) return null;
  const onLine = new Map(items.map((item) => [item.id.toString(), item.discountMinor ?? 0]));
  let sum = 0;
  for (const [orderItemId, share] of Object.entries(lines as Record<string, unknown>)) {
    const whole = onLine.get(orderItemId);
    if (whole === undefined || !Number.isInteger(share)) return null;
    if ((share as number) < 0 || (share as number) > whole) return null;
    sum += share as number;
  }
  if (sum !== entry.amountMinor) return null;
  const { valueType, value, reason } = custom;
  return {
    entry,
    discount: {
      valueType,
      value,
      reason,
      amountMinor: entry.amountMinor,
      lines: lines as Readonly<Record<string, number>>,
    },
  };
}

/** The custom discount of the order, or `null`. */
export function customDiscountOf(order: Pick<Order, "items" | "totals">): CustomDiscount | null {
  const found = customDiscountEntry(order)?.discount;
  if (found === undefined) return null;
  const { lines: _shares, ...discount } = found;
  return discount;
}

/**
 * The terms taken off lines that already carry the discounts they keep: shared over what is left of each line, by
 * largest remainder, ties to the lower line id. `custom` is `null` when it comes to nothing.
 */
export function withCustomDiscount(
  items: readonly OrderItem[],
  terms: CustomDiscountTerms,
): { readonly items: readonly OrderItem[]; readonly custom: AppliedCustomDiscount | null } {
  const left = items
    .map((item) => ({
      id: item.id.toString(),
      minor: item.lineTotal.amountMinor - (item.discountMinor ?? 0),
    }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const amountMinor = customDiscountAmount(
    terms,
    left.reduce((sum, line) => sum + line.minor, 0),
  );
  if (amountMinor === 0) return { items, custom: null };
  const shares = shareByWeight(
    amountMinor,
    left.map((line) => line.minor),
  );
  const lines = Object.fromEntries(
    left.flatMap((line, index) => {
      const share = shares[index] ?? 0;
      return share > 0 ? [[line.id, share] as const] : [];
    }),
  );
  return {
    items: items.map((item) => {
      const share = lines[item.id.toString()];
      return share === undefined
        ? item
        : OrderItem.create(
            UniqueEntityId.from(item.id.toString()),
            item.snapshot,
            item.quantity,
            item.refunded,
            (item.discountMinor ?? 0) + share,
          );
    }),
    custom: { ...terms, amountMinor, lines },
  };
}
