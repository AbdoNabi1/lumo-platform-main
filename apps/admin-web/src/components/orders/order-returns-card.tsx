import Link from "next/link";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from "@platform/ui";
import { fetchReturnByOrder, fetchReturnsByOrder } from "@/lib/api/returns";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { canonicalRef } from "@/lib/returns/check";
import type { ReturnListDto } from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import { ReturnStatusBadge } from "./order-status-badge";
import { LineLabel } from "./returns/line-label";
import type { OrderLineName } from "./returns/returns-board";

/** The stored facts both reads carry: the plural read's returns and the old singular one. */
export interface ReturnSummaryFacts {
  readonly status: string;
  readonly rmaNumber: string | null;
  readonly approved: boolean | null;
  readonly refundOutcome: string | null;
  readonly refundAmountMinor: number | null;
  readonly refundCurrency: string | null;
  readonly items: readonly {
    readonly orderItemRef: string;
    readonly productRef: string;
    readonly quantity: number;
    readonly reasonCode: string;
  }[];
}

/** A refund is a stored DECISION with its amount, never money that moved. */
function decisionText(facts: ReturnSummaryFacts, t: Dictionary, locale: Locale): string | null {
  const { refundOutcome, refundAmountMinor, refundCurrency } = facts;
  if (refundOutcome === "replacement") return t.returnScreen.replacementDecision;
  if (refundOutcome === "repair") return t.returnScreen.repairDecision;
  if (refundOutcome !== "refund") return null;
  return refundAmountMinor === null || refundCurrency === null
    ? t.returnScreen.refundDecisionNoAmount
    : t.returnScreen.refundDecision.replace(
        "{amount}",
        formatCurrency(locale, refundAmountMinor, refundCurrency),
      );
}

/** The read-only summary of one return. */
export function ReturnSummary({
  returnRequest,
  orderLines,
  newest = false,
  t,
  locale,
}: {
  readonly returnRequest: ReturnSummaryFacts;
  readonly orderLines: readonly OrderLineName[];
  readonly newest?: boolean;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const decision = decisionText(returnRequest, t, locale);
  const nameOf = (ref: string, fallback: string) =>
    orderLines.find((line) => canonicalRef(line.ref) === canonicalRef(ref)) ?? {
      name: fallback,
      variantTitle: null,
    };
  return (
    <div className="flex flex-col gap-2 text-sm">
      {newest && <Badge className="self-start">{t.returnScreen.newest}</Badge>}
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground">{t.orderDetail.returnStatus}</span>
        <ReturnStatusBadge status={returnRequest.status} t={t} />
      </div>
      {returnRequest.rmaNumber !== null && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{t.orderDetail.returnRma}</span>
          <bdi dir="auto" className="font-mono text-xs">
            {returnRequest.rmaNumber}
          </bdi>
        </div>
      )}
      {returnRequest.approved !== null && (
        <div className="flex items-center justify-between gap-3">
          <span className="text-muted-foreground">{t.orderDetail.returnApproval}</span>
          <Badge variant={returnRequest.approved ? "success" : "destructive"}>
            {returnRequest.approved ? t.orderDetail.returnApproved : t.orderDetail.returnRejected}
          </Badge>
        </div>
      )}
      {decision !== null && <p>{decision}</p>}
      <div>
        <p className="text-muted-foreground mb-1 text-xs font-medium">
          {t.orderDetail.returnItems}
        </p>
        <ul className="flex flex-col gap-1">
          {returnRequest.items.map((item) => (
            <li key={item.orderItemRef} className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground truncate">
                <LineLabel line={nameOf(item.orderItemRef, item.productRef)} /> × {item.quantity}
              </span>
              <bdi dir="auto" className="text-muted-foreground text-xs">
                {item.reasonCode}
              </bdi>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** An older API (no plural read): its one return, read-only, with the note that an update is needed. */
export async function LegacyReturn({
  orderId,
  orderLines,
  t,
  locale,
}: {
  readonly orderId: string;
  readonly orderLines: readonly OrderLineName[];
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchReturnByOrder(orderId);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 py-4 text-sm">
        <p role="note">{t.returnScreen.legacy}</p>
        {result.outcome === "ok" ? (
          <ReturnSummary
            returnRequest={result.returnRequest}
            orderLines={orderLines}
            t={t}
            locale={locale}
          />
        ) : (
          <p className="text-muted-foreground">
            {result.outcome === "not_found"
              ? t.orderDetail.returnsNotRequested
              : t.orderDetail.returnsUnavailable}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

/** Only a readable, open and really empty list is "no return". */
function isEmpty(list: ReturnListDto): boolean {
  return (
    list.items.length === 0 &&
    list.unreadable.length === 0 &&
    list.blocked === null &&
    list.createRefusal === null
  );
}

const canOpen = (list: ReturnListDto) =>
  list.createRefusal === null &&
  list.returnable.some((line) => !line.blocked && line.available > 0);

/**
 * The order page's Returns panel: a read-only summary of ALL the order's returns and the link to the returns page. No
 * operation lives here, so only one page owns them.
 */
export async function OrderReturnsCard({
  orderId,
  orderItems,
  t,
  locale,
}: {
  readonly orderId: string;
  /** The order's own lines: where a returned line's name and variant come from. */
  readonly orderItems: readonly {
    readonly id: string;
    readonly name: string;
    readonly variantTitle: string | null;
  }[];
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchReturnsByOrder(orderId);
  const orderLines = () =>
    orderItems.map(({ id, name, variantTitle }) => ({ ref: id, name, variantTitle }));
  if (result.outcome === "legacy") {
    return <>{await LegacyReturn({ orderId, orderLines: orderLines(), t, locale })}</>;
  }
  const link = (label: string) => (
    <Button variant="outline" size="sm" asChild className="self-start">
      <Link href={`/orders/${orderId}/returns`}>{label}</Link>
    </Button>
  );

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.orderDetail.returns}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {result.outcome !== "ok" ? (
          <p className="text-muted-foreground text-sm">{t.orderDetail.returnsUnavailable}</p>
        ) : (
          <>
            {result.list.unreadable.length > 0 && (
              <p className="text-sm">{t.returnScreen.unreadable}</p>
            )}
            {result.list.blocked !== null && <p className="text-sm">{t.returnScreen.blocked}</p>}
            {result.list.createRefusal !== null && (
              <p className="text-sm">{t.returnScreen.createRefused}</p>
            )}
            {result.list.items.map((returnRequest, index) => (
              <div
                key={returnRequest.id}
                data-return={returnRequest.id}
                className="border-border rounded-xl border p-3"
              >
                <ReturnSummary
                  returnRequest={returnRequest}
                  orderLines={orderLines()}
                  newest={index === result.list.items.length - 1}
                  t={t}
                  locale={locale}
                />
              </div>
            ))}
            {isEmpty(result.list) && (
              <p className="text-muted-foreground text-sm">{t.orderDetail.returnsNotRequested}</p>
            )}
            {link(
              result.list.items.length > 0 || result.list.unreadable.length > 0
                ? t.orderDetail.manageReturn
                : canOpen(result.list)
                  ? t.orderDetail.openReturn
                  : t.orderDetail.viewReturns,
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function OrderReturnsCardSkeleton({ t }: { readonly t: Dictionary }) {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <CardTitle>{t.orderDetail.returns}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </CardContent>
    </Card>
  );
}
