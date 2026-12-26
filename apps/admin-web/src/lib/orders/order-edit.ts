import type { OrderDetailDto } from "@/lib/api/orders";
import { MAX_DRAFT_AMOUNT_MINOR } from "@/lib/orders/draft-orders";
import { typedMinorUnits } from "@/lib/products/money";
import {
  count,
  filled,
  flag,
  isRecord,
  listOf,
  nullable,
  oneOf,
  optional,
  shape,
  text,
} from "@/lib/returns/check";

/** Wave 3b-4a — editing an unpaid cash order: what the API says, what staff change, and what is sent. Client-safe. */

export const ORDER_EDIT_REASON_MAX = 500;
export const ORDER_EDIT_MAX_LINES = 100;
/** Wave 3b-4b: the bounds of a discount staff give by hand; a fixed one is bounded as a draft's is. */
export const CUSTOM_DISCOUNT_MAX_MINOR = MAX_DRAFT_AMOUNT_MINOR;
export const CUSTOM_DISCOUNT_REASON_MAX = 255;
/** A fee is kept in an INT4 column. */
const MAX_AMOUNT_MINOR = 2_147_483_647;

export const ORDER_EDIT_BLOCKS = [
  "closed",
  "payment",
  "shipped",
  "label",
  "records",
  "unsupported",
] as const;
export type OrderEditBlock = (typeof ORDER_EDIT_BLOCKS)[number];
export const orderEditBlockOf = (value: unknown): OrderEditBlock | undefined =>
  ORDER_EDIT_BLOCKS.find((block) => block === value);

/** A discount given by hand: an amount in minor units, or a whole percentage. */
export interface CustomDiscountTerms {
  readonly valueType: "fixed" | "percentage";
  readonly value: number;
  readonly reason: string | null;
}

/** The terms, and what they take off. */
export interface CustomDiscountDto extends CustomDiscountTerms {
  readonly amountMinor: number;
}

/** Whether staff may edit the order now. Absent from an older API. */
export interface OrderEditBlockDto {
  readonly allowed: boolean;
  /** Absent when allowed, when the viewer may not edit, and when it could not be read. */
  readonly blockedBy?: string;
  /** Present when allowed. */
  readonly orderVersion?: number;
  /** The one on the order, when allowed. Absent from an API that knows no such discount. */
  readonly customDiscount?: CustomDiscountDto | null;
}

export interface OrderEditedLineDto {
  readonly name: string;
  readonly variantTitle: string | null;
  /** Sent only when the name alone does not say which line it was. Absent from an older API. */
  readonly sku?: string;
  readonly from: number;
  readonly to: number;
}

/** One saved edit, as the order's timeline shows it. */
export interface OrderEditRecordDto {
  readonly at: string;
  readonly staffName: string | null;
  readonly reason: string | null;
  readonly added: readonly OrderEditedLineDto[];
  readonly removed: readonly OrderEditedLineDto[];
  readonly changed: readonly OrderEditedLineDto[];
  /** Both present when the fee changed. */
  readonly shippingFrom?: number;
  readonly shippingTo?: number;
  /** Both present when the terms of the discount given by hand changed; `null` is no discount. */
  readonly customDiscountFrom?: CustomDiscountDto | null;
  readonly customDiscountTo?: CustomDiscountDto | null;
  readonly beforeTotalMinor: number;
  readonly afterTotalMinor: number;
}

const customDiscountDto = shape({
  valueType: oneOf("fixed", "percentage"),
  value: count,
  reason: nullable(text),
  amountMinor: count,
});
const blockDto = shape({
  allowed: flag,
  blockedBy: optional(filled),
  orderVersion: optional(count),
  customDiscount: optional(nullable(customDiscountDto)),
});
const editedLine = shape({
  name: text,
  variantTitle: nullable(text),
  sku: optional(text),
  from: count,
  to: count,
});
const recordDto = shape({
  at: filled,
  staffName: nullable(text),
  reason: nullable(text),
  added: listOf(editedLine),
  removed: listOf(editedLine),
  changed: listOf(editedLine),
  shippingFrom: optional(count),
  shippingTo: optional(count),
  customDiscountFrom: optional(nullable(customDiscountDto)),
  customDiscountTo: optional(nullable(customDiscountDto)),
  beforeTotalMinor: count,
  afterTotalMinor: count,
});
/** One side of a change without the other says nothing that can be believed. */
const editRecord = (value: unknown): boolean =>
  recordDto(value) &&
  isRecord(value) &&
  (value["customDiscountFrom"] === undefined) === (value["customDiscountTo"] === undefined);
export const isOrderEditBlockDto = (value: unknown): value is OrderEditBlockDto => blockDto(value);
export const isOrderEditRecords = (value: unknown): value is readonly OrderEditRecordDto[] =>
  listOf(editRecord)(value);

export interface OrderEditChanges {
  /** New quantities of lines of the order; 0 removes one. A line not named is unchanged. */
  readonly lines: readonly { readonly orderItemId: string; readonly quantity: number }[];
  readonly add: readonly {
    readonly productId: string;
    readonly variantId: string;
    readonly quantity: number;
  }[];
  /** Absent: the order's fee stays. */
  readonly shippingMinor?: number;
  /** Absent: the order's discount stays. `null`: it is removed. */
  readonly discount?: CustomDiscountTerms | null;
}

export interface OrderEditBody extends OrderEditChanges {
  /** Names this save: sent again it answers the same, and never edits twice. */
  readonly attemptId: string;
  readonly orderVersion: number;
  readonly expectedTotalMinor: number;
  readonly reason?: string;
  /** Whether the customer is mailed the updated order; absent is no. */
  readonly notifyCustomer?: boolean;
}

export interface OrderEditTotals {
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly shippingMinor: number;
  readonly shippingDiscountMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly totalMinor: number;
}

export interface OrderEditPreviewLine {
  /** `null`: a line the edit would add. */
  readonly orderItemId: string | null;
  readonly productId: string;
  readonly variantId: string | null;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly unitPriceMinor: number;
  readonly quantity: number;
  readonly discountMinor: number;
}

export interface OrderEditShortage {
  readonly productId: string;
  readonly variantId: string;
  /** The units to hold on top of what is held. */
  readonly requested: number;
  readonly available: number;
  readonly name: string;
  readonly variantTitle: string | null;
}

export interface OrderEditPreview {
  readonly orderVersion: number;
  readonly currency: string;
  readonly lines: readonly OrderEditPreviewLine[];
  readonly before: OrderEditTotals;
  readonly after: OrderEditTotals;
  /** Absent from an API that knows no such discount. */
  readonly customDiscount?: CustomDiscountDto | null;
  readonly differenceMinor: number;
  readonly stopsFulfilment: boolean;
  readonly shortages: readonly OrderEditShortage[];
}

const totalsDto = shape({
  subtotalMinor: count,
  discountMinor: count,
  shippingMinor: count,
  shippingDiscountMinor: count,
  taxMinor: count,
  taxIncluded: flag,
  totalMinor: count,
});
const shortageDto = shape({
  productId: filled,
  variantId: filled,
  requested: count,
  available: count,
  name: text,
  variantTitle: nullable(text),
});
const previewDto = shape({
  orderVersion: count,
  currency: filled,
  lines: listOf(
    shape({
      orderItemId: nullable(filled),
      productId: filled,
      variantId: nullable(filled),
      name: text,
      variantTitle: nullable(text),
      sku: nullable(text),
      unitPriceMinor: count,
      quantity: count,
      discountMinor: count,
    }),
  ),
  before: totalsDto,
  after: totalsDto,
  customDiscount: optional(nullable(customDiscountDto)),
  differenceMinor: (value) => Number.isSafeInteger(value),
  stopsFulfilment: flag,
  shortages: listOf(shortageDto),
});
export const isOrderEditPreview = (value: unknown): value is OrderEditPreview => previewDto(value);
export const isOrderEditShortages = (value: unknown): value is readonly OrderEditShortage[] =>
  listOf(shortageDto)(value);

export interface OrderEditOutcomeDto {
  readonly orderId: string;
  readonly attemptId: string;
  readonly currency: string;
  readonly beforeTotalMinor: number;
  readonly afterTotalMinor: number;
  readonly differenceMinor: number;
  readonly at: string;
}

const outcomeDto = shape({
  orderId: filled,
  attemptId: filled,
  currency: filled,
  beforeTotalMinor: count,
  afterTotalMinor: count,
  differenceMinor: (value) => Number.isSafeInteger(value),
  at: filled,
});
export const isOrderEditOutcome = (value: unknown): value is OrderEditOutcomeDto =>
  outcomeDto(value);

/** Why the API, or the account check, would not do it. */
export interface OrderEditRefusal {
  /** The API's code, or "SESSION", "FORBIDDEN", "RELOAD_REQUIRED", "ACCOUNT". */
  readonly code: string;
  readonly message?: string;
  readonly blockedBy?: string;
  /** With `ORDER_EDIT_CHANGED`, when one could be made. */
  readonly preview?: OrderEditPreview;
  readonly shortages?: readonly OrderEditShortage[];
  /** The request's fields that were refused. */
  readonly fields?: readonly string[];
}

export type OrderEditPreviewAnswer =
  | { readonly status: "ok"; readonly preview: OrderEditPreview }
  | (OrderEditRefusal & { readonly status: "refused" })
  | { readonly status: "failed" };

export type OrderEditSaveState =
  | { readonly status: "idle" }
  | { readonly status: "saved"; readonly outcome: OrderEditOutcomeDto }
  | (OrderEditRefusal & { readonly status: "refused" })
  /** It may or may not have been saved: the same request is the only safe next one. */
  | { readonly status: "lost" };

/** One line of the form: a line of the order, or one being added. */
export interface OrderEditLine {
  readonly key: string;
  /** `null`: the line is being added. */
  readonly orderItemId: string | null;
  readonly productId: string;
  readonly variantId: string | null;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly imageUrl: string | null;
  readonly unitPriceMinor: number | null;
  /** The quantity on the order; 0 for a line being added. */
  readonly was: number;
  readonly quantity: number;
  readonly removed: boolean;
}

/** What the form is made of, read with the order. */
export interface OrderEditFacts {
  readonly orderId: string;
  readonly currency: string;
  readonly orderVersion: number;
  readonly shippingMinor: number;
  readonly lines: readonly OrderEditLine[];
  /** Absent: the API knows no discount given by hand, so none is shown or sent. */
  readonly customDiscount?: CustomDiscountDto | null;
}

/** `null`: the API does not offer an edit of this order, or did not say which version it offers it for. */
export function orderEditFactsOf(order: OrderDetailDto): OrderEditFacts | null {
  const { edit, totals } = order;
  if (edit?.allowed !== true || edit.orderVersion === undefined || totals === null) return null;
  return {
    orderId: order.id,
    currency: order.currency,
    orderVersion: edit.orderVersion,
    shippingMinor: totals.shippingMinor,
    ...(edit.customDiscount === undefined ? {} : { customDiscount: edit.customDiscount }),
    lines: order.items.map((item) => ({
      key: item.id,
      orderItemId: item.id,
      productId: item.productId,
      variantId: item.variantRef,
      name: item.name,
      variantTitle: item.variantTitle,
      sku: item.sku,
      imageUrl: item.imageUrl ?? null,
      unitPriceMinor: item.unitPriceMinor,
      was: item.quantity,
      quantity: item.quantity,
      removed: false,
    })),
  };
}

/**
 * Two variants of one product must never read the same. Without a variant title the SKU stands in: give it only when
 * another line has the same name.
 */
export const lineLabel = ({
  name,
  variantTitle,
  sku,
}: {
  readonly name: string;
  readonly variantTitle: string | null;
  readonly sku?: string | null;
}): string => {
  const which = variantTitle || sku;
  return which ? `${name} (${which})` : name;
};

/** A typed fee in minor units; `null` when it is empty or not money, never 0 for that. */
export function feeMinorOf(typed: string, currency: string): number | null {
  const minor = typedMinorUnits(typed, currency);
  return minor === null || minor > MAX_AMOUNT_MINOR ? null : minor;
}

/** The terms alone: what is sent, and what two discounts are compared by. */
export const termsOf = (discount: CustomDiscountTerms | null): CustomDiscountTerms | null =>
  discount === null
    ? null
    : { valueType: discount.valueType, value: discount.value, reason: discount.reason };

const sameTerms = (a: CustomDiscountTerms | null, b: CustomDiscountTerms | null): boolean =>
  a === null || b === null
    ? a === b
    : a.valueType === b.valueType && a.value === b.value && a.reason === b.reason;

export function changesOf(
  lines: readonly OrderEditLine[],
  feeMinor: number,
  shippingMinor: number,
  discount: CustomDiscountTerms | null,
  /** The one on the order. */
  was: CustomDiscountTerms | null,
): OrderEditChanges {
  return {
    lines: lines.flatMap(({ orderItemId, was, quantity, removed }) => {
      const next = removed ? 0 : quantity;
      return orderItemId === null || next === was ? [] : [{ orderItemId, quantity: next }];
    }),
    add: lines.flatMap(({ orderItemId, productId, variantId, quantity }) =>
      orderItemId === null && variantId !== null ? [{ productId, variantId, quantity }] : [],
    ),
    ...(feeMinor === shippingMinor ? {} : { shippingMinor: feeMinor }),
    ...(sameTerms(discount, was) ? {} : { discount: termsOf(discount) }),
  };
}

export const asksNothing = ({ lines, add, shippingMinor, discount }: OrderEditChanges): boolean =>
  lines.length === 0 && add.length === 0 && shippingMinor === undefined && discount === undefined;

export interface PickedVariant {
  readonly productId: string;
  readonly variantId: string;
  readonly title: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly imageUrl: string | null;
  readonly unitPriceMinor: number | null;
}

/** A variant that is already a line raises that line, or undoes its removal: it is never a second line. */
export function addPicked(
  lines: readonly OrderEditLine[],
  picked: PickedVariant,
  max: number,
): readonly OrderEditLine[] {
  const same = (line: OrderEditLine) =>
    line.productId === picked.productId && line.variantId === picked.variantId;
  if (lines.some(same)) {
    return lines.map((line) =>
      !same(line)
        ? line
        : line.removed
          ? { ...line, removed: false }
          : { ...line, quantity: Math.min(max, line.quantity + 1) },
    );
  }
  return [
    ...lines,
    {
      key: `new:${picked.variantId}`,
      orderItemId: null,
      productId: picked.productId,
      variantId: picked.variantId,
      name: picked.title,
      variantTitle: picked.variantTitle,
      sku: picked.sku,
      imageUrl: picked.imageUrl,
      unitPriceMinor: picked.unitPriceMinor,
      was: 0,
      quantity: 1,
      removed: false,
    },
  ];
}

/** The shortage of this line; an old line without a variant is matched by its product. */
export const shortageOf = (
  line: OrderEditLine,
  shortages: readonly OrderEditShortage[],
): OrderEditShortage | undefined =>
  line.removed
    ? undefined
    : shortages.find((shortage) =>
        line.variantId === null
          ? shortage.productId === line.productId
          : shortage.variantId === line.variantId,
      );
