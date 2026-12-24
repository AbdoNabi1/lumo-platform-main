import { parseWholeQuantity } from "@/lib/digits";
import { typedMinorUnits } from "@/lib/products/money";
import {
  REFUND_LINE_SOURCES,
  type RefundContextDto,
  type RefundContextLine,
  type RefundLineSource,
} from "./refund-context";

/**
 * Wave 3b-2b — what staff typed on the refund page, and what it comes to against the limits read last. The API decides
 * again under the order's lock; this only says it before anything is sent. Client-safe.
 */

export const REFUND_REASON_MAX = 500;

export interface RefundDraft {
  /** Typed text by {@link draftKey}; absent or blank is none. */
  readonly quantities: Readonly<Record<string, string>>;
  readonly shipping: string;
  /** `null`: not typed, so it follows the suggestion. */
  readonly amount: string | null;
  readonly reason: string;
  readonly notify: boolean;
}

export const EMPTY_REFUND_DRAFT: RefundDraft = {
  quantities: {},
  shipping: "",
  amount: null,
  reason: "",
  notify: true,
};

export interface RefundIntentLine {
  readonly orderItemId: string;
  readonly from: RefundLineSource;
  readonly quantity: number;
}

/** Exactly what is confirmed, and then posted. */
export interface RefundIntent {
  readonly amountMinor: number;
  readonly shippingMinor: number;
  readonly currency: string;
  readonly lines: readonly RefundIntentLine[];
  readonly reason: string;
  readonly notifyCustomer: boolean;
}

export type RefundFieldError = "invalid" | "over";

export interface RefundReading {
  readonly itemsMinor: number;
  readonly shippingMinor: number;
  readonly shippingLeftMinor: number;
  /** Units and shipping together, never more than is left to refund. */
  readonly suggestedMinor: number;
  /** By {@link draftKey}, `shipping` or `amount`. */
  readonly errors: Readonly<Record<string, RefundFieldError>>;
  /** Draft keys with something typed, of lines the last read no longer has. */
  readonly gone: readonly string[];
  /** `null` while anything is wrong. */
  readonly intent: RefundIntent | null;
}

export const draftKey = (orderItemId: string, from: RefundLineSource): string =>
  `${from}:${orderItemId}`;

const blank = (typed: string | undefined) => typed === undefined || typed.trim() === "";

/**
 * What `quantity` more units of a line come to. The API's own rule (`unitsAmount`): rounded on the running total, so
 * a line refunded in parts gives back exactly the line.
 */
function unitsMinor({ netMinor, ordered, refunded }: RefundContextLine, quantity: number): number {
  const upTo = (units: number) =>
    Number((BigInt(netMinor) * BigInt(Math.min(units, ordered))) / BigInt(ordered));
  return upTo(refunded + quantity) - upTo(refunded);
}

export function readRefundDraft(draft: RefundDraft, context: RefundContextDto): RefundReading {
  const errors: Record<string, RefundFieldError> = {};
  const lines: RefundIntentLine[] = [];
  const known = new Set<string>();
  let itemsMinor = 0;
  for (const line of context.lines) {
    let units = 0;
    for (const from of REFUND_LINE_SOURCES) {
      const key = draftKey(line.orderItemId, from);
      known.add(key);
      const typed = draft.quantities[key];
      const quantity = blank(typed) ? 0 : parseWholeQuantity(typed ?? "");
      if (quantity === "invalid") errors[key] = "invalid";
      else if (quantity > line[from]) errors[key] = "over";
      else if (quantity > 0) {
        units += quantity;
        lines.push({ orderItemId: line.orderItemId, from, quantity });
      }
    }
    itemsMinor += unitsMinor(line, units);
  }
  // a line the last read no longer has: what was typed for it is not dropped in silence
  const gone = Object.keys(draft.quantities).filter(
    (key) => !known.has(key) && !blank(draft.quantities[key]),
  );
  for (const key of gone) errors[key] = "over";

  const { currency, refundableMinor } = context;
  const shippingLeftMinor = Math.max(
    0,
    context.shipping.paidMinor - context.shipping.refundedMinor,
  );
  const shipping = blank(draft.shipping) ? 0 : typedMinorUnits(draft.shipping, currency);
  if (shipping === null) errors["shipping"] = "invalid";
  else if (shipping > shippingLeftMinor) errors["shipping"] = "over";
  const shippingMinor = errors["shipping"] === undefined ? (shipping ?? 0) : 0;

  const suggestedMinor = Math.min(refundableMinor, itemsMinor + shippingMinor);
  const amountMinor =
    draft.amount === null ? suggestedMinor : typedMinorUnits(draft.amount, currency);
  if (amountMinor === null || amountMinor < 1) errors["amount"] = "invalid";
  else if (amountMinor > refundableMinor) errors["amount"] = "over";

  return {
    itemsMinor,
    shippingMinor,
    shippingLeftMinor,
    suggestedMinor,
    errors,
    gone,
    intent:
      amountMinor === null || Object.keys(errors).length > 0
        ? null
        : {
            amountMinor,
            shippingMinor,
            currency,
            lines,
            reason: draft.reason.trim(),
            notifyCustomer: draft.notify,
          },
  };
}
