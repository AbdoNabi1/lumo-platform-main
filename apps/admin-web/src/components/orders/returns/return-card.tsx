"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { ReturnStatusBadge } from "@/components/orders/order-status-badge";
import { formatCurrency, formatDateTime } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { ReturnActionPermissions } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";
import { staffLabel } from "@/lib/staff-label";
import type { RefundSettlementValue, ReturnLineDto, ReturnV2Dto } from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import { AcceptForm } from "./accept-form";
import type { OrderFacts } from "./accept-rules";
import { CloseForm } from "./close-form";
import { DecisionForm } from "./decision-form";
import { InspectionForm } from "./inspection-form";
import { LineLabel, type LineName } from "./line-label";
import { OutstandingContext } from "./operation-shell";
import { RETURNS_TITLE_ID } from "./page-title";
import { ReceiveForm } from "./receive-form";
import { CloseWithoutRefundForm, FinishRefundForm, refundOutstanding } from "./refund-forms";
import { RejectItemsForm } from "./reject-items-form";
import { ResolutionForm } from "./resolution-form";
import { RmaForm } from "./rma-form";
import { sentence } from "./sentence";
import type { ReturnIdentity } from "./use-return-operation";

export const returnHeadingId = (returnId: string) => `return-${returnId}-heading`;

function inspectionText(line: ReturnLineDto, t: Dictionary): string {
  const copy = t.returnScreen;
  const inspection = line.inspection;
  if (inspection === null) return copy.notInspected;
  if (inspection.state === "review") return copy.inspectionReview;
  if (inspection.state === "legacy") {
    return inspection.passed === true ? copy.inspectionOldPassed : copy.inspectionOldFailed;
  }
  return inspection.passed === true ? copy.inspectionPassed : copy.inspectionFailed;
}

function settlementText(settlement: RefundSettlementValue, t: Dictionary): string {
  const copy = t.returnRefund;
  return {
    completed: copy.completed,
    unconfirmed: copy.unconfirmed,
    refused: copy.refused,
    not_started: copy.notStarted,
  }[settlement];
}

/** One return: its stored facts, and the owners of what may be done to it. */
export function ReturnCard({
  orderId,
  returnRequest,
  number,
  names,
  facts,
  identity,
  permissions,
  fresh: latest,
  gone,
  newest,
  onOutstanding,
  locale,
  currency,
  refundedMinor,
  t,
}: {
  readonly orderId: string;
  /** The order's own currency. */
  readonly currency: string;
  /** What the order's recorded refunds come to. */
  readonly refundedMinor: number;
  readonly returnRequest: ReturnV2Dto;
  /** Its place among the order's returns, oldest first. */
  readonly number: number;
  /** Order line ref (canonical) -> the product and variant the order names. */
  readonly names: Readonly<Record<string, LineName>>;
  /** What the order and its list say of this return's lines. */
  readonly facts: OrderFacts;
  readonly identity: ReturnIdentity;
  readonly permissions: ReturnActionPermissions;
  /** The list on screen is the latest read. */
  readonly fresh: boolean;
  /** This return is no longer in the readable list: no facts, nothing to start. */
  readonly gone: boolean;
  /** The latest of the returns that can be read. */
  readonly newest: boolean;
  readonly onOutstanding: (returnId: string, owner: string, value: boolean) => void;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const copy = t.returnScreen;
  const { id, status, receipt, rejection, rmaNumber, approved, approvalNote } = returnRequest;
  const settlement = returnRequest.refundSettlement;
  const fresh = latest && !gone;
  /** A line the order no longer names is called by its product. */
  const productOf = (ref: string) =>
    returnRequest.items.find((line) => canonicalRef(line.orderItemRef) === canonicalRef(ref))
      ?.productRef ?? "";
  const lineName = (ref: string): LineName =>
    names[canonicalRef(ref)] ?? { name: productOf(ref), variantTitle: null };
  /** A kept card offers only checking and discarding. */
  const may = (permitted: boolean) => permitted && !gone;
  const report = useCallback(
    (owner: string, value: boolean) => onOutstanding(id, owner, value),
    [id, onOutstanding],
  );
  // the recovery panels of this return's operations are placed here, above its card
  const [panelHost, setPanelHost] = useState<HTMLDivElement | null>(null);
  const owner = {
    orderId,
    returnRequest,
    identity,
    fresh,
    // a kept card may go away with its last message: focus then needs something that stays
    headingId: gone ? RETURNS_TITLE_ID : returnHeadingId(id),
    panelHost,
    t,
  };

  // an id is not a name: the server's label, or nobody in particular
  const staff = (actorId: string, label: string | undefined): ReactNode => {
    if (actorId === identity.principalId) return copy.you;
    const name = staffLabel(label, actorId);
    return name ? <bdi dir="auto">{name}</bdi> : copy.staffMember;
  };
  const by = (
    template: string,
    who: { readonly actorId: string; readonly actorLabel?: string },
    at: string,
  ) =>
    sentence(template, {
      name: staff(who.actorId, who.actorLabel),
      date: formatDateTime(locale, at),
    });

  const amount =
    returnRequest.refundAmountMinor !== null && returnRequest.refundCurrency !== null
      ? formatCurrency(locale, returnRequest.refundAmountMinor, returnRequest.refundCurrency)
      : null;

  return (
    <OutstandingContext.Provider value={report}>
      <div data-return={id} className="flex flex-col gap-3">
        <div ref={setPanelHost} className="flex flex-col gap-3 empty:hidden" />
        <Card>
          <CardHeader>
            <CardTitle as="h2" id={returnHeadingId(id)} tabIndex={-1}>
              {copy.returnTitle.replace("{number}", String(number))}
            </CardTitle>
            {newest && <Badge>{copy.newest}</Badge>}
            {!gone && <ReturnStatusBadge status={status} t={t} />}
          </CardHeader>
          <CardContent className="flex flex-col gap-4 text-sm">
            {gone && <p role="note">{copy.goneNow}</p>}
            {!gone && (
              <div className="flex flex-col gap-1">
                {rmaNumber !== null && (
                  <p>
                    {t.orderDetail.returnRma}:{" "}
                    <bdi dir="auto" className="font-mono text-xs">
                      {rmaNumber}
                    </bdi>
                  </p>
                )}
                {approved !== null && (
                  <p>
                    {t.orderDetail.returnApproval}:{" "}
                    {approved ? t.orderDetail.returnApproved : t.orderDetail.returnRejected}
                  </p>
                )}
                {approvalNote !== null && (
                  <p className="text-muted-foreground">
                    {copy.decisionNote}: <bdi dir="auto">{approvalNote}</bdi>
                  </p>
                )}
                {receipt !== null && (
                  <p>
                    {by(
                      receipt.kind === "manual" ? copy.receivedBy : copy.legacyReceipt,
                      receipt,
                      receipt.receivedAt,
                    )}
                  </p>
                )}
                {returnRequest.receiptEvidence === "missing" && <p>{copy.receiptMissing}</p>}
                {rejection !== null && <p>{by(copy.rejectedBy, rejection, rejection.decidedAt)}</p>}
                {returnRequest.refundOutcome === "refund" && settlement === undefined && (
                  <p>
                    {amount === null
                      ? copy.refundDecisionNoAmount
                      : copy.refundDecision.replace("{amount}", amount)}
                  </p>
                )}
                {returnRequest.refundOutcome === "refund" && settlement !== undefined && (
                  <>
                    <p>
                      {amount === null
                        ? t.returnRefund.decisionNoAmount
                        : t.returnRefund.decision.replace("{amount}", amount)}
                    </p>
                    <p className="flex flex-wrap items-center gap-2 font-medium">
                      <span>{settlementText(settlement, t)}</span>
                      {settlement === "unconfirmed" && (
                        <Link href={`/orders/${orderId}`} className="underline">
                          {t.returnRefund.openOrder}
                        </Link>
                      )}
                    </p>
                  </>
                )}
                {returnRequest.refundOutcome === "replacement" && <p>{copy.replacementDecision}</p>}
                {returnRequest.refundOutcome === "repair" && <p>{copy.repairDecision}</p>}
              </div>
            )}
            {/* a kept card states nothing: the same elements stay, so no line's owner starts over */}
            <ul role={gone ? "presentation" : undefined} className="flex flex-col gap-2">
              {returnRequest.items.map((line) => (
                <li
                  key={line.orderItemRef}
                  role={gone ? "presentation" : undefined}
                  aria-labelledby={gone ? undefined : `${returnHeadingId(id)}-${line.orderItemRef}`}
                  className={gone ? undefined : "border-border rounded-xl border p-3"}
                >
                  {!gone && (
                    <p className="font-medium">
                      <span id={`${returnHeadingId(id)}-${line.orderItemRef}`}>
                        <LineLabel line={lineName(line.orderItemRef)} />
                      </span>{" "}
                      <span className="tabular-nums">× {line.quantity}</span>
                    </p>
                  )}
                  {!gone && (
                    <>
                      <p className="text-muted-foreground">
                        {sentence(copy.reason, { reason: <bdi dir="auto">{line.reasonCode}</bdi> })}
                      </p>
                      {line.reasonNote !== null && (
                        <p className="text-muted-foreground">
                          <bdi dir="auto">{line.reasonNote}</bdi>
                        </p>
                      )}
                      {status !== "requested" && status !== "approved" && status !== "rejected" && (
                        <p className="text-muted-foreground">{inspectionText(line, t)}</p>
                      )}
                    </>
                  )}
                  <InspectionForm
                    {...owner}
                    line={line}
                    name={lineName(line.orderItemRef)}
                    permitted={may(permissions.canInspect)}
                  />
                </li>
              ))}
            </ul>
            {!gone && returnRequest.inspectionReview && <p>{copy.inspectionReviewReturn}</p>}
            <ReceiveForm {...owner} permitted={may(permissions.canReceive)} />
            <AcceptForm
              {...owner}
              permitted={may(permissions.canAccept)}
              gone={gone}
              facts={facts}
              nameOf={lineName}
              canRecord={{
                inspection: may(permissions.canInspect),
                receipt: may(permissions.canReceive),
              }}
              decidedBy={
                returnRequest.acceptDecision === null
                  ? null
                  : by(
                      t.returnAccept.acceptedBy,
                      returnRequest.acceptDecision,
                      returnRequest.acceptDecision.decidedAt,
                    )
              }
            />
            <RejectItemsForm {...owner} permitted={may(permissions.canAccept)} />
            <DecisionForm {...owner} permitted={may(permissions.canDecide)} />
            <ResolutionForm
              {...owner}
              permitted={may(permissions.canResolve)}
              canRefund={may(permissions.canRefund)}
              gone={gone}
              currency={currency}
              locale={locale}
            />
            <RmaForm {...owner} permitted={may(permissions.canIssueRma)} />
            <FinishRefundForm
              {...owner}
              permitted={may(permissions.canRefund)}
              amount={amount ?? ""}
              alreadyRefunded={
                refundedMinor > 0 ? formatCurrency(locale, refundedMinor, currency) : null
              }
            />
            <CloseForm {...owner} permitted={may(permissions.canClose)} />
            <CloseWithoutRefundForm
              {...owner}
              permitted={may(permissions.canClose && permissions.canRefund)}
            />
            {may(permissions.canClose && !permissions.canRefund) &&
              refundOutstanding(returnRequest) && (
                <p className="text-muted-foreground">{t.returnRefund.adminOnly}</p>
              )}
          </CardContent>
        </Card>
      </div>
    </OutstandingContext.Provider>
  );
}
