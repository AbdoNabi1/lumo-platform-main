import Link from "next/link";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Skeleton } from "@platform/ui";
import { fetchReturnByOrder, fetchReturnsByOrder } from "@/lib/api/returns";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import { ReturnStatusBadge } from "./order-status-badge";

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
  t,
  locale,
}: {
  readonly returnRequest: ReturnSummaryFacts;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const decision = decisionText(returnRequest, t, locale);
  return (
    <div className="flex flex-col gap-2 text-sm">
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
                <bdi dir="auto">{item.productRef}</bdi> × {item.quantity}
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
  t,
  locale,
}: {
  readonly orderId: string;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchReturnByOrder(orderId);
  return (
    <Card>
      <CardContent className="flex flex-col gap-3 py-4 text-sm">
        <p role="note">{t.returnScreen.legacy}</p>
        {result.outcome === "ok" ? (
          <ReturnSummary returnRequest={result.returnRequest} t={t} locale={locale} />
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

/**
 * The order page's Returns panel: a read-only summary of ALL the order's returns and the link to the returns page. No
 * operation lives here, so only one page owns them.
 */
export async function OrderReturnsCard({
  orderId,
  t,
  locale,
}: {
  readonly orderId: string;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchReturnsByOrder(orderId);
  if (result.outcome === "legacy") {
    return <>{await LegacyReturn({ orderId, t, locale })}</>;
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
            {result.list.items.map((returnRequest) => (
              <div key={returnRequest.id} className="border-border rounded-xl border p-3">
                <ReturnSummary returnRequest={returnRequest} t={t} locale={locale} />
              </div>
            ))}
            {result.list.items.length === 0 && result.list.unreadable.length === 0 ? (
              <>
                <p className="text-muted-foreground text-sm">{t.orderDetail.returnsNotRequested}</p>
                {link(t.orderDetail.openReturn)}
              </>
            ) : (
              link(t.orderDetail.manageReturn)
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
