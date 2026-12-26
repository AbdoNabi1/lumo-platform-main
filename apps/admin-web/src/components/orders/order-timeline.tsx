import Link from "next/link";
import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { ReactNode } from "react";
import type { OrderHistoryEntryDto, OrderRefundDto, TimelineEntryDto } from "@/lib/api/orders";
import { formatCalendarDay, formatCurrency, formatDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { OrderEditRecordDto } from "@/lib/orders/order-edit";
import {
  activityHref,
  activityLabel,
  isolateName,
  mergeTimeline,
} from "@/lib/orders/order-timeline";
import {
  refundLines,
  refundTitle,
  timelineRefunds,
  type RefundedItem,
} from "@/lib/orders/refund-line";
import { paymentMethodLabel } from "@/lib/payment-method-label";
import type { Dictionary } from "@/messages/en";
import { OrderCommentComposer } from "./order-comment-composer";
import { OrderCommentItem } from "./order-comment-item";
import { editTitle, OrderEditDetails } from "./order-edit-timeline";

/**
 * One timeline line in words: "Order placed", "Payment of $19.99 pending (Cash on delivery)",
 * "Payment of $19.99 received". `{total}` is the order total and `{method}` how the customer pays; a
 * pending payment with no known method drops the parenthesis. A lifecycle event this build has no
 * words for is shown as its raw name rather than hidden.
 */
function eventLabel(
  type: string,
  context: { readonly total: string; readonly paymentProvider: string | null },
  t: Dictionary,
): string {
  const labels = t.orderPage.timeline as Record<string, string>;
  const key =
    type === "payment_requested" && context.paymentProvider === null
      ? "payment_requestedNoMethod"
      : type;
  const template = labels[key];
  if (template === undefined) return type;
  return template
    .replace("{total}", context.total)
    .replace("{method}", paymentMethodLabel(context.paymentProvider, t));
}

function Line({
  label,
  at,
  newest,
  locale,
  author,
  href,
  children,
}: {
  readonly label: ReactNode;
  /** An activity line that opens something (the draft an order came from). */
  readonly href?: string | null;
  readonly at: string;
  /** A deleted comment keeps its author: "name · time" under the line. */
  readonly author?: string;
  readonly newest: boolean;
  readonly locale: Locale;
  /** More about it, between the line and its time. */
  readonly children?: ReactNode;
}) {
  return (
    <li className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className={
          newest
            ? "bg-primary mt-1.5 size-2.5 shrink-0 rounded-full"
            : "bg-border mt-1.5 size-2.5 shrink-0 rounded-full"
        }
      />
      <div className="min-w-0">
        <p className="text-sm font-medium">
          {href === undefined || href === null ? (
            label
          ) : (
            <Link href={href} className="hover:underline">
              {label}
            </Link>
          )}
        </p>
        {children}
        <p className="text-muted-foreground text-xs">
          {author === undefined
            ? formatDateTime(locale, at)
            : `${isolateName(author)} · ${formatDateTime(locale, at)}`}
        </p>
      </div>
    </li>
  );
}

/**
 * Shopify's order timeline (spec §2.4): the comment composer on top (staff who may comment), then ONE
 * list merging the lifecycle `history` and the staff `entries`, newest first, grouped by the shop's
 * calendar day. Comments show author, time and text with Edit/Delete as the API allows; activity reads
 * "Ahmed archived this order".
 */
export function OrderTimeline({
  history,
  totalMinor,
  currency,
  paymentProvider,
  t,
  locale,
  entries = [],
  timeZone = "UTC",
  orderId,
  canComment = false,
  refunds = [],
  items = [],
  edits,
}: {
  readonly history: readonly OrderHistoryEntryDto[];
  readonly totalMinor: number;
  readonly currency: string;
  readonly paymentProvider: string | null;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly entries?: readonly TimelineEntryDto[];
  /** The shop's time zone — the day groups follow its calendar. */
  readonly timeZone?: string;
  readonly orderId?: string;
  /** `orders:comment`, decided on the server. */
  readonly canComment?: boolean;
  /** Wave 3b-2b: the order's recorded refunds, built here from the money record; no copy of them is stored. */
  readonly refunds?: readonly OrderRefundDto[];
  /** The order's lines, to name what a refund was for. */
  readonly items?: readonly RefundedItem[];
  /** Wave 3b-4a: the order's saved edits, newest first. `null`: they could not be read. Absent: an older API. */
  readonly edits?: readonly OrderEditRecordDto[] | null | undefined;
}) {
  const context = { total: formatCurrency(locale, totalMinor, currency), paymentProvider };
  const days = mergeTimeline(
    history,
    entries,
    timeZone,
    timelineRefunds(refunds, history),
    edits ?? [],
  );
  const newest = days[0]?.items[0];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.orderDetail.timeline}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {canComment && orderId !== undefined && <OrderCommentComposer orderId={orderId} t={t} />}
        {edits === null && (
          <p role="note" className="text-muted-foreground text-sm">
            {t.orderEdit.timeline.unavailable}
          </p>
        )}
        {days.map((group) => {
          const dayLabel = formatCalendarDay(locale, group.day);
          return (
            <section key={group.day} aria-label={dayLabel} className="flex flex-col gap-3">
              <h4 className="text-muted-foreground text-xs font-medium">{dayLabel}</h4>
              <ol className="flex flex-col gap-4">
                {group.items.map((item) => {
                  if (item.kind === "event") {
                    return (
                      <Line
                        key={`${item.event.type}-${item.event.occurredAt}`}
                        label={eventLabel(item.event.type, context, t)}
                        at={item.at}
                        newest={item === newest}
                        locale={locale}
                      />
                    );
                  }
                  if (item.kind === "refund") {
                    const { refund } = item;
                    const amount = formatCurrency(locale, refund.amountMinor, refund.currency);
                    return (
                      <Line
                        key={refund.id}
                        label={refundTitle(refund, amount, t)}
                        at={item.at}
                        newest={item === newest}
                        locale={locale}
                      >
                        {refundLines(refund, items).map((line) => (
                          <p key={line} className="break-words text-sm">
                            <bdi dir="auto">{line}</bdi>
                          </p>
                        ))}
                        {refund.detail?.reason != null && (
                          <p dir="auto" className="whitespace-pre-wrap break-words text-sm">
                            {refund.detail.reason}
                          </p>
                        )}
                      </Line>
                    );
                  }
                  if (item.kind === "edit") {
                    const { edit } = item;
                    return (
                      <Line
                        key={`edit-${edit.at}`}
                        label={editTitle(edit, t)}
                        at={item.at}
                        newest={item === newest}
                        locale={locale}
                      >
                        <OrderEditDetails edit={edit} currency={currency} t={t} locale={locale} />
                      </Line>
                    );
                  }
                  const entry = item.entry;
                  if (entry.kind === "comment" && !entry.deleted && orderId !== undefined) {
                    return (
                      <OrderCommentItem
                        key={entry.id}
                        orderId={orderId}
                        entry={entry}
                        t={t}
                        locale={locale}
                      />
                    );
                  }
                  return (
                    <Line
                      key={entry.id}
                      label={activityLabel(entry, t)}
                      href={activityHref(entry)}
                      at={item.at}
                      {...(entry.kind === "comment" && entry.deleted
                        ? { author: entry.authorName ?? t.orderTimeline.staff }
                        : {})}
                      newest={item === newest}
                      locale={locale}
                    />
                  );
                })}
              </ol>
            </section>
          );
        })}
      </CardContent>
    </Card>
  );
}
