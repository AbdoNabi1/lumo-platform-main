"use client";

import { useState } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { DraftDiscountDialog } from "@/components/draft-orders/draft-discount-dialog";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { CUSTOM_DISCOUNT_MAX_MINOR, type CustomDiscountTerms } from "@/lib/orders/order-edit";
import { isolateName } from "@/lib/orders/order-timeline";
import type { Dictionary } from "@/messages/en";
import { Problem, fill } from "../refund/refund-field";

/**
 * Wave 3b-4b — the one discount staff give an order by hand, on its edit page. The dialog is the draft's. What it takes
 * off is only ever what the preview of the changes on screen said.
 */
export function OrderEditDiscountCard({
  discount,
  onOrder,
  amountMinor,
  currency,
  buttonId,
  errorId,
  refused,
  onChange,
  onFocus,
  t,
  locale,
}: {
  readonly discount: CustomDiscountTerms | null;
  /** The one the order has now. */
  readonly onOrder: CustomDiscountTerms | null;
  /** Absent while there is no preview of what is on screen. */
  readonly amountMinor: number | undefined;
  readonly currency: string;
  /** The card's first button, whichever it is now: where focus goes. */
  readonly buttonId: string;
  readonly errorId: string;
  /** The API did not accept these terms. */
  readonly refused: boolean;
  readonly onChange: (next: CustomDiscountTerms | null) => void;
  readonly onFocus: () => void;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const k = t.orderEdit.custom;
  const [open, setOpen] = useState(false);
  const money = (minor: number) => formatCurrency(locale, minor, currency);
  const shown = discount ?? onOrder;
  const gone = discount === null && onOrder !== null;
  const described = refused ? errorId : undefined;
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{k.title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col items-start gap-2 text-sm">
        {shown !== null && (
          <div className="flex min-w-0 max-w-full flex-wrap items-baseline gap-x-3 gap-y-1">
            <span
              dir="auto"
              className={
                gone ? "min-w-0 break-words line-through" : "min-w-0 break-words font-medium"
              }
            >
              {shown.reason ?? k.defaultName}
            </span>
            <bdi className={gone ? "tabular-nums line-through" : "tabular-nums"}>
              {shown.valueType === "percentage" ? `${shown.value}%` : money(shown.value)}
            </bdi>
            {gone && <span className="text-muted-foreground">{k.removed}</span>}
          </div>
        )}
        {discount !== null && amountMinor !== undefined && (
          <p className="text-muted-foreground">
            {fill(k.takesOff, { amount: isolateName(money(amountMinor)) })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {discount !== null ? (
            <>
              <Button
                id={buttonId}
                type="button"
                variant="outline"
                aria-label={k.editLabel}
                aria-describedby={described}
                onClick={() => setOpen(true)}
              >
                {k.edit}
              </Button>
              <Button
                type="button"
                variant="ghost"
                aria-label={k.removeLabel}
                onClick={() => {
                  onChange(null);
                  onFocus();
                }}
              >
                {k.remove}
              </Button>
            </>
          ) : gone ? (
            <Button
              id={buttonId}
              type="button"
              variant="outline"
              aria-label={k.undoLabel}
              aria-describedby={described}
              onClick={() => {
                onChange(onOrder);
                onFocus();
              }}
            >
              {k.undo}
            </Button>
          ) : (
            <Button
              id={buttonId}
              type="button"
              variant="outline"
              aria-describedby={described}
              onClick={() => setOpen(true)}
            >
              {k.add}
            </Button>
          )}
        </div>
        {refused && <Problem id={errorId}>{k.refused}</Problem>}
      </CardContent>
      {open && (
        <DraftDiscountDialog
          current={discount === null ? null : { ...discount, reason: discount.reason ?? "" }}
          currency={currency}
          errors={{
            fixed: fill(k.amountError, {
              max: isolateName(money(CUSTOM_DISCOUNT_MAX_MINOR)),
            }),
            percentage: k.percentError,
          }}
          onApply={(next) =>
            onChange(next === null ? null : { ...next, reason: next.reason || null })
          }
          onClose={() => {
            setOpen(false);
            onFocus();
          }}
          t={t}
        />
      )}
    </Card>
  );
}
