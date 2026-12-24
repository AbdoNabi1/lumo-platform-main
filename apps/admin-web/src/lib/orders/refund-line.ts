import { lineText, type LineName } from "@/components/orders/returns/line-label";
import type { OrderHistoryEntryDto, OrderRefundDto } from "@/lib/api/orders";
import type { Dictionary } from "@/messages/en";
import { isolateName } from "./order-timeline";

/** Wave 3b-2b — one recorded refund in words, for the payment card and the timeline. Client-safe. */

/** An order line as the order read names it. */
export interface RefundedItem extends LineName {
  readonly id: string;
}

/** "Ahmed refunded EGP 25.00"; a refund made elsewhere names nobody. */
export function refundTitle({ detail }: OrderRefundDto, money: string, t: Dictionary): string {
  const words = t.orderTimeline;
  if (detail === undefined) return words.refundedElsewhere.replace("{amount}", () => money);
  const author = isolateName(detail.staffName ?? words.staff);
  // one pass, so a name is never read as a placeholder
  return words.refunded.replace(/\{(author|amount)\}/g, (_, slot) =>
    slot === "author" ? author : money,
  );
}

/** "Toy · Red × 3": one per product line, whether its units had shipped or not. */
export function refundLines(
  { detail }: OrderRefundDto,
  items: readonly RefundedItem[],
): readonly string[] {
  return items.flatMap((item) => {
    const units = (detail?.lines ?? [])
      .filter((line) => line.orderItemId === item.id)
      .reduce((sum, line) => sum + line.quantity, 0);
    return units === 0 ? [] : [lineText(item, units)];
  });
}

/** Without the earlier refunds that the order's own "refunded" event already tells. */
export function timelineRefunds(
  refunds: readonly OrderRefundDto[],
  history: readonly OrderHistoryEntryDto[],
): readonly OrderRefundDto[] {
  return history.some((event) => event.type === "refunded")
    ? refunds.filter((refund) => refund.source !== "backfill")
    : refunds;
}
