"use client";

import {
  startTransition,
  useActionState,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { refundUnitsAction } from "@/app/orders/refund-actions";
import { CheckboxRow } from "@/components/products/editor/field";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { RefundContextDto } from "@/lib/orders/refund-context";
import {
  EMPTY_REFUND_DRAFT,
  moneyOf,
  readRefundDraft,
  REFUND_REASON_MAX,
  restockPlaces,
  type RefundDraft,
  type RefundIntent,
} from "@/lib/orders/refund-draft";
import { isolateName } from "@/lib/orders/order-timeline";
import { refundUnknown, type RefundActionState } from "@/lib/orders/refund-state";
import { paymentMethodLabel } from "@/lib/payment-method-label";
import { fromMinorUnits } from "@/lib/products/money";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";
import type { Dictionary } from "@/messages/en";
import { focusIfLost, REFUND_TITLE_ID } from "../order-focus";
import { ConfirmDialog } from "../returns/confirm-dialog";
import { lineText } from "../returns/line-label";
import type { ReturnIdentity } from "../returns/operation-types";
import { useConfirm } from "../returns/use-confirm";
import { useRefundAttempt } from "../use-refund-attempt";
import { fill, Problem } from "./refund-field";
import { RefundGroup, RefundReviewLines } from "./refund-lines";

interface Outcome {
  readonly answer: RefundActionState;
  /** What the answer is about; `null` before the first. */
  readonly intent: RefundIntent | null;
  readonly reused: boolean;
}
const NOTHING_YET: Outcome = { answer: { status: "idle" }, intent: null, reused: false };

function formOf(
  orderId: string,
  attemptId: string,
  { tenantId, principalId }: ReturnIdentity,
  intent: RefundIntent,
): FormData {
  const data = new FormData();
  data.set("orderId", orderId);
  data.set("attemptId", attemptId);
  data.set("amountMinor", String(intent.amountMinor));
  data.set("shippingMinor", String(intent.shippingMinor));
  data.set("currency", intent.currency);
  data.set("lines", JSON.stringify(intent.lines));
  data.set("reason", intent.reason);
  data.set("notifyCustomer", String(intent.notifyCustomer));
  data.set(PAGE_TENANT_FIELD, tenantId ?? "");
  data.set(PAGE_PRINCIPAL_FIELD, principalId ?? "");
  return data;
}

/**
 * Wave 3b-2b — Shopify's refund page: units in two groups, shipping, an amount that follows them until it is typed, a
 * staff note, and whether the customer is told. Nothing is sent without the confirm.
 *
 * It owns the draft, the one request and its answer, and stays mounted whatever the page reads next: the answer changes
 * what can be refunded, so only the fields come and go with `context`, never what was typed or what was answered. One
 * paid refund ends it.
 */
export function RefundForm({
  context,
  identity,
  locale,
  t,
}: {
  readonly context: RefundContextDto;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const k = t.refundPage;
  const { orderId, currency, unconfirmedRefund } = context;
  const orderHref = `/orders/${orderId}`;
  const money = (minor: number) => formatCurrency(locale, minor, currency);
  const router = useRouter();
  const id = useId();
  const fieldId = (key: string) => `${id}-${key}`;
  const trigger = useRef<HTMLButtonElement>(null);
  const locked = useRef(false);
  const attempts = useRefundAttempt({ orderId, identity });
  const [draft, setDraft] = useState<RefundDraft>(EMPTY_REFUND_DRAFT);
  /** After the first press mistakes are shown as they stand, also against limits that were read again. */
  const [checked, setChecked] = useState(false);
  const [{ answer, intent: answered, reused }, dispatch, busy] = useActionState(
    async (_previous: Outcome, intent: RefundIntent): Promise<Outcome> => {
      try {
        const attempt = await attempts.begin(["units", moneyOf(intent)]);
        let result: RefundActionState;
        try {
          result = await refundUnitsAction(
            { status: "idle" },
            formOf(orderId, attempt.id, identity, intent),
          );
        } catch {
          // the connection was lost on the way: the refund may have been made
          result = refundUnknown(t.refundState.lost);
        }
        attempt.settle(result);
        return { answer: result, intent, reused: attempt.reused };
      } finally {
        locked.current = false;
      }
    },
    NOTHING_YET,
  );

  const done = answer.status === "success";
  const open = !done && context.canRefund;
  const reading = readRefundDraft(draft, context);
  const errors = checked && !busy ? reading.errors : {};
  // the field the API refused stays marked until something is typed
  const [typedSince, setTypedSince] = useState<RefundActionState | null>(null);
  const refusal = !busy && answer.status === "error" ? answer : null;
  // a repeat of a refund that was found unpaid meanwhile: nobody refused anything now
  const refusalText =
    reused && refusal?.message === t.refundState.refused ? k.earlierUnpaid : refusal?.message;
  const refusedField = (name: string) =>
    refusal !== null && typedSince !== answer && refusal.fieldErrors[name] !== undefined;
  const type = (change: Partial<RefundDraft>) => {
    setDraft((before) => ({ ...before, ...change }));
    setTypedSince(answer);
  };

  const { intent } = reading;
  const confirm = useConfirm<RefundIntent>({
    now:
      open && intent !== null
        ? { basis: JSON.stringify(intent), mode: "first", payload: intent }
        : null,
    over: !open,
    busy,
    succeeded: !busy && done,
  });
  const asked = confirm.ticket?.payload;

  const left = useRef(false);
  useEffect(() => {
    if (!done || left.current) return;
    left.current = true;
    router.push(orderHref);
  }, [done, router, orderHref]);

  const { gone } = reading;
  const showGone = checked && gone.length > 0;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || locked.current || !open) return;
    setChecked(true);
    if (intent !== null) {
      confirm.ask();
      return;
    }
    const [first] = Object.keys(reading.errors);
    if (first !== undefined) setFocusOn({ field: gone.includes(first) ? "gone" : first });
  };
  // once the mistake is drawn: the button of a line that is gone is only there then
  const [focusOn, setFocusOn] = useState<{ readonly field: string } | null>(null);
  useEffect(() => {
    if (focusOn !== null) document.getElementById(`${id}-${focusOn.field}`)?.focus();
  }, [focusOn, id]);

  const send = (payload: RefundIntent) => {
    if (locked.current) return;
    locked.current = true;
    startTransition(() => dispatch(payload));
  };

  const provider = context.provider;
  const warning =
    provider === "cod"
      ? t.orderPage.confirmRefundCash
      : provider === "manual"
        ? t.orderPage.confirmRefundManual
        : fill(k.confirmOnline, { provider: paymentMethodLabel(provider, t) });
  const items = context.lines.flatMap((line) => {
    const units = (asked?.lines ?? [])
      .filter((one) => one.orderItemId === line.orderItemId)
      .reduce((sum, one) => sum + one.quantity, 0);
    return units > 0 ? [lineText(line, units)] : [];
  });

  const back = restockPlaces(asked?.lines ?? [], context);

  const amountText =
    draft.amount ??
    (reading.suggestedMinor > 0 ? fromMinorUnits(reading.suggestedMinor, currency) : "");
  const described = (...ids: (string | false)[]) => ids.filter(Boolean).join(" ") || undefined;
  const said = answered === null ? "" : money(answered.amountMinor);

  return (
    <>
      <p role="status" className={done ? "text-sm font-medium" : "sr-only"}>
        {done ? fill(reused ? k.doneAgain : k.done, { amount: said }) : ""}
      </p>
      {refusal !== null && unconfirmedRefund === undefined && (
        <p role="alert" id={fieldId("refusal")} className="text-destructive text-sm">
          {refusalText}
        </p>
      )}
      {!open && !done && (
        <Card>
          <CardContent className="py-6 text-sm">
            <p role="note">
              {unconfirmedRefund === undefined
                ? k.nothingLeft
                : fill(k.unconfirmed, {
                    amount: formatCurrency(
                      locale,
                      unconfirmedRefund.amountMinor,
                      unconfirmedRefund.currency,
                    ),
                  })}
            </p>
          </CardContent>
        </Card>
      )}
      {!open && (
        <Button asChild variant="outline" className="self-start">
          <Link href={orderHref}>{k.back}</Link>
        </Button>
      )}
      {open && (
        <form noValidate onSubmit={submit} className="grid gap-6 lg:grid-cols-3 [&>*]:min-w-0">
          <fieldset disabled={busy} className="flex flex-col gap-6 lg:col-span-2">
            {(["unfulfilled", "fulfilled"] as const).map((group) => (
              <RefundGroup
                key={group}
                group={group}
                lines={context.lines}
                quantities={draft.quantities}
                errors={errors}
                fieldId={fieldId}
                onType={(key, typed) => type({ quantities: { ...draft.quantities, [key]: typed } })}
                restock={{
                  ...reading.restock,
                  on: draft.restock,
                  shelves: draft.shelves,
                  onToggle: (restock) => type({ restock }),
                  onShelf: (line, itemId) =>
                    type({ shelves: { ...draft.shelves, [line]: itemId } }),
                }}
                orderId={orderId}
                currency={currency}
                locale={locale}
                t={t}
              />
            ))}
            <RefundReviewLines lines={context.lines} t={t} />
            {showGone && (
              <div className="flex flex-wrap items-center gap-3">
                <Problem id={fieldId("gone-error")}>{k.errorGone}</Problem>
                <Button
                  id={fieldId("gone")}
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-describedby={fieldId("gone-error")}
                  onClick={() => {
                    type({
                      quantities: Object.fromEntries(
                        Object.entries(draft.quantities).filter(([key]) => !gone.includes(key)),
                      ),
                    });
                    // this button goes with the line
                    trigger.current?.focus();
                  }}
                >
                  {k.clearGone}
                </Button>
              </div>
            )}

            <Card>
              <CardHeader>
                <CardTitle as="h2">{k.shipping}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-1">
                {reading.shippingLeftMinor === 0 && draft.shipping.trim() === "" ? (
                  <p className="text-muted-foreground text-sm">{k.shippingNone}</p>
                ) : (
                  <>
                    <Label htmlFor={fieldId("shipping")}>{k.shippingAmount}</Label>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id={fieldId("shipping")}
                        inputMode="decimal"
                        className="w-32"
                        placeholder={fromMinorUnits(0, currency)}
                        value={draft.shipping}
                        aria-invalid={
                          errors["shipping"] !== undefined ||
                          refusedField("shippingMinor") ||
                          undefined
                        }
                        aria-describedby={described(
                          fieldId("shipping-left"),
                          errors["shipping"] !== undefined && fieldId("shipping-error"),
                          refusedField("shippingMinor") && fieldId("refusal"),
                        )}
                        onChange={(event) => type({ shipping: event.target.value })}
                      />
                      <span
                        id={fieldId("shipping-left")}
                        className="text-muted-foreground text-sm tabular-nums"
                      >
                        {fill(k.shippingLeft, { amount: money(reading.shippingLeftMinor) })}
                      </span>
                    </div>
                    {errors["shipping"] !== undefined && (
                      <Problem id={fieldId("shipping-error")}>
                        {errors["shipping"] === "invalid"
                          ? fill(k.errorMoney, { currency })
                          : fill(k.errorMoneyMax, { amount: money(reading.shippingLeftMinor) })}
                      </Problem>
                    )}
                  </>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="flex flex-col gap-1 pt-4 sm:pt-5">
                <Label htmlFor={fieldId("reason")}>{k.reason}</Label>
                <textarea
                  id={fieldId("reason")}
                  rows={2}
                  maxLength={REFUND_REASON_MAX}
                  value={draft.reason}
                  aria-describedby={fieldId("reason-hint")}
                  onChange={(event) => type({ reason: event.target.value })}
                  className="border-input bg-card text-foreground rounded-xl border px-3.5 py-2 text-sm"
                />
                <p id={fieldId("reason-hint")} className="text-muted-foreground text-xs">
                  {k.reasonHint}
                </p>
              </CardContent>
            </Card>
          </fieldset>

          <Card className="self-start">
            <CardHeader>
              <CardTitle as="h2">{k.summary}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <fieldset disabled={busy} className="flex flex-col gap-4">
                <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm tabular-nums">
                  <dt>{k.items}</dt>
                  <dd>{money(reading.itemsMinor)}</dd>
                  <dt>{k.shippingLine}</dt>
                  <dd>{money(reading.shippingMinor)}</dd>
                  <dt className="font-medium">{k.suggested}</dt>
                  <dd className="font-medium">{money(reading.suggestedMinor)}</dd>
                </dl>
                {context.estimated && (
                  <p className="text-muted-foreground text-xs">{k.estimated}</p>
                )}
                <div className="flex flex-col gap-1">
                  <Label htmlFor={fieldId("amount")}>{k.amount}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      id={fieldId("amount")}
                      inputMode="decimal"
                      value={amountText}
                      aria-invalid={
                        errors["amount"] !== undefined || refusedField("amountMinor") || undefined
                      }
                      aria-describedby={described(
                        fieldId("available"),
                        errors["amount"] !== undefined && fieldId("amount-error"),
                        refusedField("amountMinor") && fieldId("refusal"),
                      )}
                      onChange={(event) => type({ amount: event.target.value })}
                    />
                    <bdi dir="ltr" className="text-muted-foreground text-sm">
                      {currency}
                    </bdi>
                  </div>
                  <p id={fieldId("available")} className="text-muted-foreground text-xs">
                    {fill(k.available, { amount: money(context.refundableMinor) })}
                  </p>
                  {errors["amount"] !== undefined && (
                    <Problem id={fieldId("amount-error")}>
                      {errors["amount"] === "over"
                        ? fill(k.errorMoneyMax, { amount: money(context.refundableMinor) })
                        : amountText.trim() === ""
                          ? k.errorAmountEmpty
                          : fill(k.errorMoney, { currency })}
                    </Problem>
                  )}
                  {draft.amount !== null &&
                    reading.suggestedMinor > 0 &&
                    draft.amount !== fromMinorUnits(reading.suggestedMinor, currency) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="self-start"
                        onClick={() => {
                          type({ amount: null });
                          // this button goes once the suggestion is back
                          document.getElementById(fieldId("amount"))?.focus();
                        }}
                      >
                        {fill(k.useSuggested, { amount: money(reading.suggestedMinor) })}
                      </Button>
                    )}
                </div>
                <CheckboxRow
                  label={k.notify}
                  checked={draft.notify}
                  onChange={(event) => type({ notify: event.target.checked })}
                />
              </fieldset>
              <Button
                ref={trigger}
                type="submit"
                variant="destructive"
                aria-disabled={busy || undefined}
                className="aria-disabled:opacity-50"
              >
                {busy
                  ? k.submitting
                  : intent === null
                    ? k.submitEmpty
                    : fill(k.submit, { amount: money(intent.amountMinor) })}
              </Button>
            </CardContent>
          </Card>
        </form>
      )}

      <ConfirmDialog
        open={confirm.ticket !== null}
        onClose={confirm.close}
        onClosed={() => {
          if (trigger.current?.isConnected) trigger.current.focus();
          else focusIfLost(REFUND_TITLE_ID);
        }}
        title={
          asked === undefined ? "" : fill(k.confirmTitle, { amount: money(asked.amountMinor) })
        }
        description={warning}
        cancelLabel={k.cancel}
        confirmLabel={busy ? k.submitting : k.confirm}
        pending={busy}
        disabled={busy || !confirm.stands}
        refusal={confirm.ticket?.sent ? (refusalText ?? null) : null}
        onConfirm={() => confirm.confirm(send)}
      >
        <div className="flex flex-col gap-1 text-sm">
          <p>
            {items.length === 0
              ? k.confirmNoLines
              : fill(k.confirmLines, { items: items.join(locale === "ar" ? "، " : ", ") })}
          </p>
          {back.map(({ warehouseName, quantity }) => (
            <p key={warehouseName ?? ""}>
              {fill(k.confirmRestock, {
                count: String(quantity),
                place: isolateName(warehouseName ?? t.returnAccept.unnamedLocation),
              })}
            </p>
          ))}
          {asked?.lines.some(
            (line) => line.from === "fulfilled" && line.restockItemId === undefined,
          ) && <p>{back.length === 0 ? k.confirmNoRestock : k.confirmSomeRestock}</p>}
          {asked !== undefined && asked.shippingMinor > 0 && (
            <p>{fill(k.confirmShipping, { amount: money(asked.shippingMinor) })}</p>
          )}
          <p>{asked?.notifyCustomer ? k.confirmNotify : k.confirmSilent}</p>
        </div>
      </ConfirmDialog>
    </>
  );
}
