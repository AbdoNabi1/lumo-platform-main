"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { AlertTriangleIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { FulfillmentDetailDto, FulfillmentQuantityClass } from "@/lib/api/fulfillment";
import { canMarkShippedFrom } from "@/lib/fulfillment-lifecycle";
import { isHttpUrl } from "@/lib/fulfillment/mark-shipped-input";
import type { NamedOrderLine } from "@/lib/fulfillment/item-label";
import { formatDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import { FulfilmentItemsList } from "./fulfilment-items-list";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";
import { OrderMarkShippedOwner } from "./order-mark-shipped-owner";
import { FulfillmentStatusBadge } from "./order-status-badge";

/**
 * What the server's list read answered. `ok` carries the collection (oldest first, `[]` only for a successful
 * empty one); `forbidden` is a 403 and `unavailable` any other failure — neither is ever shown as "no
 * fulfilments".
 */
export type FulfilmentListState =
  | { readonly kind: "ok"; readonly fulfillments: readonly FulfillmentDetailDto[] }
  | { readonly kind: "forbidden" }
  | { readonly kind: "unavailable" };

/** Failed pre-dispatch work: its card points to the page that offers reserve / cancel. */
const FAILED = "failed";

function classLabel(
  quantityClass: FulfillmentQuantityClass | undefined,
  t: Dictionary,
): string | null {
  if (quantityClass === undefined) return null;
  return Object.hasOwn(t.fulfillmentCard.classes, quantityClass)
    ? t.fulfillmentCard.classes[quantityClass]
    : t.fulfillmentCard.classes.unknown;
}

function Row({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** One fulfilment's card: status, class, items × qty, carrier / tracking / dates, and its own actions. */
function FulfilmentCard({
  orderId,
  fulfillment,
  number,
  lines,
  markShipped,
  onLiveChange,
  t,
  locale,
}: {
  readonly orderId: string;
  readonly fulfillment: FulfillmentDetailDto;
  readonly number: number;
  readonly lines: readonly NamedOrderLine[];
  /** The "Mark as shipped" owner's eligibility; null = the viewer may not ship at all (no control). */
  readonly markShipped: { readonly eligible: boolean } | null;
  readonly onLiveChange: (id: string, live: boolean) => void;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const copy = t.fulfillmentCard;
  const klass = classLabel(fulfillment.quantityClass, t);
  const trackingLink =
    typeof fulfillment.trackingUrl === "string" && isHttpUrl(fulfillment.trackingUrl)
      ? fulfillment.trackingUrl
      : null;
  const live = useCallback(
    (isLive: boolean) => onLiveChange(fulfillment.id, isLive),
    [onLiveChange, fulfillment.id],
  );
  const href = `/orders/${orderId}/fulfillments/${fulfillment.id}`;
  const dispatched = fulfillment.dispatchedAt ?? null;

  return (
    <li className="border-border flex flex-col gap-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">{copy.title.replace("{number}", String(number))}</h3>
        <FulfillmentStatusBadge status={fulfillment.status} t={t} />
        {klass !== null && <span className="text-muted-foreground text-xs">{klass}</span>}
      </div>
      <FulfilmentItemsList items={fulfillment.items} lines={lines} t={t} />
      <dl className="flex flex-col gap-1 text-sm">
        {fulfillment.carrier !== null && (
          <Row label={copy.carrier}>
            <bdi dir="auto">{fulfillment.carrier}</bdi>
          </Row>
        )}
        {fulfillment.trackingNumber !== null && (
          <Row label={copy.tracking}>
            <bdi dir="auto" className="font-mono text-xs">
              {fulfillment.trackingNumber}
            </bdi>
          </Row>
        )}
        {trackingLink !== null && (
          <Row label={t.orderDetail.fulfillmentTrackingLink}>
            <a
              href={trackingLink}
              target="_blank"
              rel="noopener noreferrer"
              dir="ltr"
              className="text-primary text-xs underline underline-offset-2"
            >
              <bdi>{new URL(trackingLink).host}</bdi>
            </a>
          </Row>
        )}
      </dl>
      {dispatched !== null && (
        <p className="text-muted-foreground text-xs">
          {copy.shippedOn.replace("{date}", formatDateTime(locale, dispatched))}
        </p>
      )}
      {fulfillment.deliveredAt !== null && (
        <p className="text-muted-foreground text-xs">
          {(fulfillment.status === "closed"
            ? copy.deliveredOnHistorical
            : copy.deliveredOn
          ).replace("{date}", formatDateTime(locale, fulfillment.deliveredAt))}
        </p>
      )}
      {fulfillment.status === FAILED && (
        <p role="note" className="text-sm">
          {copy.failedNote}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {markShipped !== null && (
          // One owner per fulfilment, keyed by its id: a refresh or a newly created fulfilment appended to the
          // list never retargets an open dialog (its draft, refusal, pending Cancel/Escape and focus stay).
          <OrderMarkShippedOwner
            key={fulfillment.id}
            embedded
            orderId={orderId}
            fulfillmentOrderId={fulfillment.id}
            eligible={markShipped.eligible}
            focusAfterSuccessId={ORDER_FULFILLMENT_HEADING_ID}
            onLiveChange={live}
            t={t}
          />
        )}
        <Button variant="outline" size="sm" asChild>
          <Link href={href}>
            {fulfillment.status === FAILED ? copy.retryOrCancel : copy.manage}
          </Link>
        </Button>
      </div>
    </li>
  );
}

/**
 * The order page's per-fulfilment cards (wave 3b-1b-2, R7): one card per fulfilment, oldest first, failed and
 * cancelled history included, each with its own "Mark as shipped" owner keyed by the fulfilment id.
 *
 * A fulfilment whose dialog is still open, in flight, refused or recorded (`live`) is RETAINED across a
 * refresh: if the page's re-read no longer lists it, or the list read failed, its card — and with it the
 * owner holding the draft — stays mounted until the owner lets go. The unavailable / forbidden state is shown
 * beside it, never instead of it. The fulfilments are never shown as an empty list because a read failed.
 */
export function OrderFulfilmentCards({
  orderId,
  list,
  lines,
  canShip,
  orderAllowsShipping,
  t,
  locale,
}: {
  readonly orderId: string;
  readonly list: FulfilmentListState;
  readonly lines: readonly NamedOrderLine[];
  /** `fulfillment:ship` (operator, admin), decided on the server from the session's role. */
  readonly canShip: boolean;
  /** The order is not over or fully refunded: gates only a NEW hand-off. */
  readonly orderAllowsShipping: boolean;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  // Every fulfilment any successful read has listed (latest snapshot of each), and which of them currently
  // have a live owner. A snapshot lets a card outlive a read that no longer lists it.
  const [seen, setSeen] = useState<{
    readonly source: readonly FulfillmentDetailDto[] | null;
    readonly byId: ReadonlyMap<string, FulfillmentDetailDto>;
  }>({ source: null, byId: new Map() });
  const [liveIds, setLiveIds] = useState<ReadonlySet<string>>(() => new Set());
  const current = list.kind === "ok" ? list.fulfillments : null;
  if (current !== null && current !== seen.source) {
    const byId = new Map(seen.byId);
    for (const entry of current) byId.set(entry.id, entry);
    setSeen({ source: current, byId });
  }

  const onLiveChange = useCallback((id: string, live: boolean) => {
    setLiveIds((previous) => {
      if (previous.has(id) === live) return previous;
      const next = new Set(previous);
      if (live) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const shown = current ?? [];
  const retained = [...seen.byId.values()].filter(
    (candidate) => liveIds.has(candidate.id) && !shown.some((entry) => entry.id === candidate.id),
  );
  const cards = [...shown, ...retained];

  if (cards.length === 0 && list.kind === "ok") return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.orderPage.fulfilmentsTitle}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {list.kind !== "ok" && (
          <p role="note" className="text-muted-foreground flex items-center gap-2 text-sm">
            <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
            {list.kind === "forbidden"
              ? t.orderPage.fulfilmentsForbidden
              : t.orderPage.fulfilmentsUnavailable}
          </p>
        )}
        <ul className="flex flex-col gap-3">
          {cards.map((fulfillment, index) => (
            <FulfilmentCard
              key={fulfillment.id}
              orderId={orderId}
              fulfillment={fulfillment}
              number={index + 1}
              lines={lines}
              markShipped={
                canShip
                  ? {
                      // Eligibility gates only STARTING a hand-off; an owner already open keeps itself alive.
                      eligible:
                        list.kind === "ok" &&
                        orderAllowsShipping &&
                        canMarkShippedFrom(fulfillment.status) &&
                        shown.some((entry) => entry.id === fulfillment.id),
                    }
                  : null
              }
              onLiveChange={onLiveChange}
              t={t}
              locale={locale}
            />
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
