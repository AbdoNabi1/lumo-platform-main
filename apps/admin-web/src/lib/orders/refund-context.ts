import {
  canonicalRef,
  count,
  filled,
  flag,
  isRecord,
  listOf,
  nullable,
  oneOf,
  optional,
  positive,
  shape,
  text,
} from "@/lib/returns/check";
import { isUnconfirmedRefundDto, type UnconfirmedRefundDto } from "./refund-answer";

/** Wave 3b-2b — what `GET /orders/:orderId/refund-context` says can be refunded now. Client-safe. */

/** The one version of the refund contract this page knows. */
export const REFUND_UI_VERSION = "w3b2b";

/** Where the units are, as Shopify's two groups: not shipped yet, or already with the customer. */
export const REFUND_LINE_SOURCES = ["unfulfilled", "fulfilled"] as const;
export type RefundLineSource = (typeof REFUND_LINE_SOURCES)[number];

/**
 * `ready`: one place. `choose`: they left several. `pending`: just shipped, the stock is not counted yet. `untracked`:
 * no stock was taken for them. `review`: the records do not say.
 */
const RESTOCK_STATES = ["ready", "choose", "pending", "untracked", "review"] as const;

export interface RestockPlace {
  readonly itemId: string;
  readonly warehouseName: string | null;
  /** The most units it can take back. */
  readonly remaining: number;
}

export interface RefundContextLine {
  readonly orderItemId: string;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly unitPriceMinor: number;
  readonly ordered: number;
  /** What was paid for the whole line; a suggestion when the context says `estimated`. */
  readonly netMinor: number;
  readonly refunded: number;
  /** The most that can be chosen in each group. */
  readonly unfulfilled: number;
  readonly fulfilled: number;
  readonly inOpenFulfilment: number;
  readonly onReturn: number;
  /** `false`: the line's records disagree, so it cannot be chosen by quantity. */
  readonly exact: boolean;
  /** Where the units the customer has can go back to (wave 3b-2b-2). Absent: none are there, or an older API. */
  readonly restock?: {
    readonly state: (typeof RESTOCK_STATES)[number];
    readonly candidates: readonly RestockPlace[];
  };
}

export interface RefundContextDto {
  readonly refundUiVersion: typeof REFUND_UI_VERSION;
  readonly orderId: string;
  readonly orderNumber: string;
  readonly currency: string;
  /** `null`: the order has no linked payment. */
  readonly provider: string | null;
  readonly refundableMinor: number;
  readonly canRefund: boolean;
  readonly unconfirmedRefund?: UnconfirmedRefundDto;
  /** The order has a discount it did not record line by line, or a tax on top: check the line amounts. */
  readonly estimated: boolean;
  readonly shipping: { readonly paidMinor: number; readonly refundedMinor: number };
  readonly lines: readonly RefundContextLine[];
}

const contextShape = shape({
  orderId: filled,
  orderNumber: filled,
  currency: filled,
  provider: nullable(filled),
  refundableMinor: count,
  canRefund: flag,
  unconfirmedRefund: optional(isUnconfirmedRefundDto),
  estimated: flag,
  shipping: shape({ paidMinor: count, refundedMinor: count }),
  lines: listOf(
    shape({
      orderItemId: filled,
      name: text,
      variantTitle: nullable(text),
      unitPriceMinor: count,
      ordered: positive,
      netMinor: count,
      refunded: count,
      unfulfilled: count,
      fulfilled: count,
      inOpenFulfilment: count,
      onReturn: count,
      exact: flag,
      restock: optional(
        shape({
          state: oneOf(...RESTOCK_STATES),
          candidates: listOf(
            shape({ itemId: filled, warehouseName: nullable(text), remaining: count }),
          ),
        }),
      ),
    }),
  ),
});

/** `outdated`: a contract this page does not know, so it offers nothing. */
export function readRefundContext(
  body: unknown,
  orderId: string,
): RefundContextDto | "outdated" | null {
  if (!isRecord(body)) return null;
  if (body["refundUiVersion"] !== REFUND_UI_VERSION) return "outdated";
  if (!contextShape(body)) return null;
  const context = body as unknown as RefundContextDto;
  return canonicalRef(context.orderId) === canonicalRef(orderId) ? context : null;
}
