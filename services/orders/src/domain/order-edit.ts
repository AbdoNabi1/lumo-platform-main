import { BusinessRuleError, Money, UniqueEntityId } from "@platform/domain";
import {
  type AppliedCustomDiscount,
  customDiscountEntry,
  type CustomDiscountTerms,
  isCustomDiscountTerms,
  withCustomDiscount,
} from "./custom-discount";
import { DEFAULT_DRAFT_DISCOUNT_TITLE } from "./draft-order";
import type { Order } from "./order";
import { OrderItem } from "./order-item";
import { baseLineDiscounts, shareByWeight } from "./refund-quote";
import { type OrderDiscountLine, OrderTotalsSnapshot } from "./value-objects/order-totals-snapshot";
import { ProductSnapshot } from "./value-objects/product-snapshot";

export const MAX_ORDER_EDIT_LINES = 100;
export const MAX_ORDER_EDIT_QUANTITY = 9999;
/** The amounts live in INT4 columns. */
const MAX_AMOUNT_MINOR = 2_147_483_647;

/** The new quantity of a line of the order; 0 removes it. A line not named is unchanged. */
export interface OrderEditLine {
  readonly orderItemId: string;
  readonly quantity: number;
}
/** A new line, already read from the catalog: `snapshot` carries today's price. */
export interface OrderEditAddedLine {
  readonly id: string;
  readonly snapshot: ProductSnapshot;
  readonly quantity: number;
}
export interface OrderEditChanges {
  readonly lines: readonly OrderEditLine[];
  readonly add: readonly OrderEditAddedLine[];
  /** The custom discount staff want. Absent: the present one stays; `null`: it goes. */
  readonly discount?: CustomDiscountTerms | null;
}
export interface EditedLines {
  readonly items: readonly OrderItem[];
  /** The custom discount that is inside the lines' discounts, or `null`. */
  readonly custom: AppliedCustomDiscount | null;
}
export type OrderEditRefusal =
  | "UNKNOWN_LINE"
  | "DUPLICATE_LINE"
  | "VARIANT_ALREADY_ON_ORDER"
  | "EMPTY_ORDER"
  | "TOO_MANY_LINES"
  | "INVALID_QUANTITY";

const isQuantity = (quantity: number, least: number): boolean =>
  Number.isInteger(quantity) && quantity >= least && quantity <= MAX_ORDER_EDIT_QUANTITY;

/** The snapshot of a line added today, from what the catalog says of the variant. Throws on what no order could hold. */
export function addedLineSnapshot(variant: {
  readonly productId: string;
  readonly variantId: string;
  readonly sku: string;
  readonly title: string;
  readonly variantTitle: string | null;
  readonly amountMinor: number;
  readonly currency: string;
}): ProductSnapshot {
  const { productId, variantId, sku, title, variantTitle } = variant;
  const price = Money.create(variant.amountMinor, variant.currency);
  if (!price.ok) throw price.error;
  const snapshot = ProductSnapshot.create(productId, title, price.value, {
    variantRef: variantId,
    sku,
    variantTitle,
  });
  if (!snapshot.ok) throw snapshot.error;
  return snapshot.value;
}

/** Lines of old orders have no variant: those are the same goods when the product is. */
const sameGoods = (a: ProductSnapshot, b: ProductSnapshot): boolean =>
  a.variantRef === undefined || b.variantRef === undefined
    ? a.productId === b.productId
    : a.variantRef === b.variantRef;

/**
 * The lines of the order after an edit (wave 3b-4a): the kept ones at the price they were sold at, then the new ones.
 * Every line gets a recorded discount. The discounts of the order are kept, never worked out again: a line that loses
 * units keeps the part the units left had, rounded down; added units and new lines get none. The custom discount of
 * staff (wave 3b-4b) is taken off first and worked out again from its rule on what is left of the new lines.
 */
export function editedLines(
  order: Order,
  changes: OrderEditChanges,
): EditedLines | OrderEditRefusal {
  const { discount: asked } = changes;
  if (asked && !isCustomDiscountTerms(asked)) {
    throw new BusinessRuleError("The custom discount of an edit is not valid");
  }
  const present = customDiscountEntry(order)?.discount;
  const onOrder = new Set(order.items.map((item) => item.id.toString()));
  const wanted = new Map<string, number>();
  for (const { orderItemId, quantity } of changes.lines) {
    if (wanted.has(orderItemId)) return "DUPLICATE_LINE";
    if (!onOrder.has(orderItemId)) return "UNKNOWN_LINE";
    if (!isQuantity(quantity, 0)) return "INVALID_QUANTITY";
    wanted.set(orderItemId, quantity);
  }
  if (!changes.add.every((line) => isQuantity(line.quantity, 1))) return "INVALID_QUANTITY";

  const discounts = baseLineDiscounts(
    order.items.map((item) => ({
      orderItemId: item.id.toString(),
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      discountMinor: item.discountMinor,
    })),
    order.totals?.discountMinor ?? 0,
  );
  const kept = order.items.flatMap((item) => {
    const itemId = item.id.toString();
    const quantity = wanted.get(itemId) ?? item.quantity;
    if (quantity === 0) return [];
    const discount = (discounts.get(itemId) ?? 0) - (present?.lines[itemId] ?? 0);
    const left =
      quantity < item.quantity
        ? Number((BigInt(discount) * BigInt(quantity)) / BigInt(item.quantity))
        : discount;
    return [OrderItem.create(item.id, item.snapshot, quantity, item.refunded, left)];
  });

  const taken = kept.map((item) => item.snapshot);
  for (const { snapshot } of changes.add) {
    if (taken.some((other) => sameGoods(other, snapshot))) return "VARIANT_ALREADY_ON_ORDER";
    taken.push(snapshot);
  }
  const items = [
    ...kept,
    ...changes.add.map((line) =>
      OrderItem.create(UniqueEntityId.from(line.id), line.snapshot, line.quantity, undefined, 0),
    ),
  ];
  if (items.length === 0) return "EMPTY_ORDER";
  if (items.length > MAX_ORDER_EDIT_LINES) return "TOO_MANY_LINES";
  const terms = asked === undefined ? present : asked;
  return terms ? withCustomDiscount(items, termsOf(terms)) : { items, custom: null };
}

const termsOf = ({ valueType, value, reason }: CustomDiscountTerms): CustomDiscountTerms => ({
  valueType,
  value,
  reason,
});

/**
 * The entries of the order after an edit: those it keeps, shrunk to the discounts kept, then the custom one. A marker
 * that no longer fits is dropped from its entry, so that it can never stand beside a new one.
 */
function entriesOf(
  order: Order,
  goodsMinor: number,
  shippingMinor: number,
  custom: AppliedCustomDiscount | null,
): readonly OrderDiscountLine[] {
  const replaced = customDiscountEntry(order)?.entry;
  const kept = (order.totals?.discounts ?? [])
    .filter((entry) => entry !== replaced)
    .map(({ custom: _marker, ...entry }) => entry);
  const entries = shrunk(kept, goodsMinor - (custom?.amountMinor ?? 0), shippingMinor);
  if (custom === null) return entries;
  const { amountMinor, lines, valueType, value, reason } = custom;
  return [
    ...entries,
    {
      title: reason ?? DEFAULT_DRAFT_DISCOUNT_TITLE,
      discountClass: "order",
      amountMinor,
      custom: { valueType, value, reason, lines },
    },
  ];
}

/**
 * The entries shrunk so that the `shipping` ones add up to the shipping discount and the others to the discount on
 * the goods, each group in proportion by largest remainder. An entry that reaches nothing goes.
 */
function shrunk(
  entries: readonly OrderDiscountLine[],
  goodsMinor: number,
  shippingMinor: number,
): readonly OrderDiscountLine[] {
  const amounts = entries.map(() => 0);
  for (const [shipping, total] of [
    [false, goodsMinor],
    [true, shippingMinor],
  ] as const) {
    const group = entries.flatMap((entry, index) =>
      (entry.discountClass === "shipping") === shipping ? [{ entry, index }] : [],
    );
    const shares = shareByWeight(
      total,
      group.map(({ entry }) => entry.amountMinor),
    );
    group.forEach(({ index }, at) => (amounts[index] = shares[at] ?? 0));
  }
  return entries.flatMap((entry, index) => {
    const amountMinor = amounts[index] ?? 0;
    return amountMinor > 0 ? [{ ...entry, amountMinor }] : [];
  });
}

/** The totals of the edited lines, with the shipping fee staff kept or typed and the tax worked out anew. */
export function editedTotals(
  order: Order,
  items: readonly OrderItem[],
  next: {
    readonly shippingMinor: number;
    readonly tax: { readonly taxMinor: number; readonly included: boolean };
    /** As `editedLines` answered for these items. */
    readonly custom: AppliedCustomDiscount | null;
  },
): OrderTotalsSnapshot | "TOTAL_OUT_OF_RANGE" {
  const old = order.totals;
  if (old === undefined) throw new BusinessRuleError("An order without totals cannot be edited");
  const { shippingMinor } = next;
  const { taxMinor, included } = next.tax;
  const subtotalMinor = items.reduce((sum, item) => sum + item.lineTotal.amountMinor, 0);
  const discountMinor = items.reduce((sum, item) => sum + (item.discountMinor ?? 0), 0);
  const shippingDiscountMinor = Math.min(old.shippingDiscountMinor, shippingMinor);
  const totalMinor =
    subtotalMinor -
    discountMinor +
    shippingMinor -
    shippingDiscountMinor +
    (included ? 0 : taxMinor);
  if (
    totalMinor < 1 ||
    [subtotalMinor, shippingMinor, taxMinor, totalMinor].some((value) => value > MAX_AMOUNT_MINOR)
  ) {
    return "TOTAL_OUT_OF_RANGE";
  }
  const discounts = entriesOf(order, discountMinor, shippingDiscountMinor, next.custom);
  return OrderTotalsSnapshot.create({
    subtotalMinor,
    discountMinor,
    taxMinor,
    taxIncluded: included,
    shippingMinor,
    totalMinor,
    currency: old.currency,
    ...(old.shippingMethod === undefined ? {} : { shippingMethod: old.shippingMethod }),
    ...(old.shippingName === undefined ? {} : { shippingName: old.shippingName }),
    ...(shippingDiscountMinor === 0 ? {} : { shippingDiscountMinor }),
    ...(discounts.length === 0 ? {} : { discounts }),
  });
}
