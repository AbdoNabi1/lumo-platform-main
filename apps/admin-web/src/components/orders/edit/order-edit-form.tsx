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
import { previewOrderEditAction, saveOrderEditAction } from "@/app/orders/edit-actions";
import { DraftProductPicker } from "@/components/draft-orders/draft-product-picker";
import { MAX_QUANTITY } from "@/components/draft-orders/product-line";
import { CheckboxRow } from "@/components/products/editor/field";
import type { Locale } from "@/lib/i18n";
import { newItemId } from "@/lib/online-store/new-item-id";
import {
  addPicked,
  asksNothing,
  changesOf,
  feeMinorOf,
  ORDER_EDIT_REASON_MAX,
  termsOf,
  type OrderEditFacts,
  type OrderEditLine,
  type OrderEditPreview,
  type OrderEditPreviewAnswer,
  type OrderEditRefusal,
  type OrderEditSaveState,
} from "@/lib/orders/order-edit";
import { fromMinorUnits } from "@/lib/products/money";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";
import type { Dictionary } from "@/messages/en";
import { ORDER_TITLE_ID } from "../order-focus";
import { Problem, fill } from "../refund/refund-field";
import type { ReturnIdentity } from "../returns/operation-types";
import { orderEditSentence, refusesDiscount } from "./order-edit-copy";
import { OrderEditDiscountCard } from "./order-edit-discount-card";
import { OrderEditLines } from "./order-edit-lines";
import { OrderEditSummaryTable } from "./order-edit-summary";

const PREVIEW_DEBOUNCE_MS = 400;

/** What the server said about the changes in `basis`; anything else on screen has no preview yet. */
type Shown = { readonly basis: string } & (
  | { readonly status: "ok"; readonly preview: OrderEditPreview }
  | { readonly status: "nothing" }
  /** `null`: it did not answer. */
  | { readonly status: "failed"; readonly refusal: OrderEditRefusal | null }
);
/** Nothing more can be done from this page: what it was built from no longer holds. */
type Lock = { readonly said: OrderEditRefusal | "moved"; readonly reload: boolean };
/** One request and what came of it. */
interface Sent {
  readonly data: FormData;
  readonly basis: string;
}
interface Outcome {
  readonly answer: OrderEditSaveState;
  readonly basis: string;
}

/**
 * Wave 3b-4a — Shopify's "Edit order" for an unpaid cash order. Every change is previewed by the server; Save sends
 * exactly the previewed changes. After an answer that was lost, only the very same request may be sent again.
 *
 * Only a change, a retry and the lock start a preview, and pressing Save drops whatever preview is still on its way:
 * after a save that may have gone through, a new one would be of another order.
 *
 * It is built from the facts the page was opened with and keeps them: a read made again under the form never changes
 * what is being edited. An order that moved is found by its version, and the form then locks.
 */
export function OrderEditForm({
  facts: opened,
  identity,
  locale,
  t,
}: {
  readonly facts: OrderEditFacts;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const k = t.orderEdit;
  const [facts] = useState(opened);
  const { orderId, currency, orderVersion, shippingMinor } = facts;
  const orderHref = `/orders/${orderId}`;
  const router = useRouter();
  const id = useId();
  const ids = {
    message: `${id}-message`,
    reload: `${id}-reload`,
    retry: `${id}-retry`,
    save: `${id}-save`,
    why: `${id}-why`,
    add: `${id}-add`,
    fee: `${id}-fee`,
    feeError: `${id}-fee-error`,
    discount: `${id}-discount`,
    discountError: `${id}-discount-error`,
    notifyHint: `${id}-notify-hint`,
    reason: `${id}-reason`,
    reasonHint: `${id}-reason-hint`,
    status: `${id}-status`,
  };
  const idOf = (line: OrderEditLine, control: string) => `${id}-${control}-${line.key}`;

  const [lines, setLines] = useState(facts.lines);
  const [feeText, setFeeText] = useState(() => fromMinorUnits(shippingMinor, currency));
  const [reason, setReason] = useState("");
  // the discount and the mail came with the same API: from an older one neither is shown, nor ever sent
  const offered = facts.customDiscount !== undefined;
  const onOrder = termsOf(facts.customDiscount ?? null);
  const [discount, setDiscount] = useState(onOrder);
  const [notify, setNotify] = useState(true);
  const [shown, setShown] = useState<Shown | null>(null);
  const [retries, setRetries] = useState(0);
  const [lock, setLock] = useState<Lock | null>(null);
  const [picking, setPicking] = useState(false);
  const [focusOn, setFocusOn] = useState<{ readonly id: string } | null>(null);
  /** The answer that a later change to the form has put away. */
  const [dismissed, setDismissed] = useState<Outcome | null>(null);
  const attempt = useRef<{ readonly basis: string; readonly id: string } | null>(null);
  const last = useRef<Sent | null>(null);
  const sending = useRef(false);
  const previews = useRef(0);
  const handled = useRef<Outcome | null>(null);
  const form = useRef<HTMLFormElement>(null);

  const [outcome, dispatch, busy] = useActionState(
    async (_previous: Outcome, sent: Sent): Promise<Outcome> => {
      try {
        return { answer: await saveOrderEditAction(sent.data), basis: sent.basis };
      } catch {
        // the connection was lost on the way: it may have been saved
        return { answer: { status: "lost" }, basis: sent.basis };
      } finally {
        sending.current = false;
      }
    },
    { answer: { status: "idle" }, basis: "" },
  );

  const feeMinor = feeMinorOf(feeText, currency);
  const changes =
    feeMinor === null ? null : changesOf(lines, feeMinor, shippingMinor, discount, onOrder);
  const basis = changes === null || asksNothing(changes) ? null : JSON.stringify(changes);
  const stopped = lock !== null;
  const { message: messageId, reload: reloadId, discount: discountId } = ids;

  useEffect(() => {
    if (basis === null || stopped) return;
    const mine = ++previews.current;
    const timer = setTimeout(() => {
      if (mine !== previews.current) return;
      void previewOrderEditAction(orderId, JSON.parse(basis) as unknown)
        .catch((): OrderEditPreviewAnswer => ({ status: "failed" }))
        .then((answer) => {
          // an older answer, or one Save overtook, says nothing about what is on screen now
          if (mine !== previews.current) return;
          if (answer.status === "failed") {
            setShown({ basis, status: "failed", refusal: null });
          } else if (answer.status === "ok") {
            if (answer.preview.orderVersion === orderVersion) {
              setShown({ basis, status: "ok", preview: answer.preview });
            } else {
              setLock({ said: "moved", reload: true });
              setFocusOn({ id: reloadId });
            }
          } else if (answer.code === "ORDER_NOT_EDITABLE") {
            setLock({ said: answer, reload: false });
            setFocusOn({ id: messageId });
          } else if (answer.code === "NOTHING_CHANGED") {
            setShown({ basis, status: "nothing" });
          } else {
            setShown({ basis, status: "failed", refusal: answer });
            if (refusesDiscount(answer)) setFocusOn({ id: discountId });
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [basis, stopped, retries, orderId, orderVersion, messageId, reloadId, discountId]);

  const { answer } = outcome;
  const saved = answer.status === "saved";
  const lost = answer.status === "lost";
  const locked = busy || saved || lost || stopped;
  const refusal = !busy && answer.status === "refused" && dismissed !== outcome ? answer : null;

  const { status: statusId, retry: retryId, fee: feeId, reason: reasonFieldId } = ids;

  // Once per answer: what it means for the form, and where focus goes.
  useEffect(() => {
    const said = outcome.answer;
    if (said.status === "idle" || handled.current === outcome) return;
    handled.current = outcome;
    if (said.status === "saved") {
      setFocusOn({ id: statusId });
      router.push(`${orderHref}#${ORDER_TITLE_ID}`);
      return;
    }
    if (said.status === "lost") {
      setFocusOn({ id: retryId });
      return;
    }
    let target = messageId;
    if (said.code === "ORDER_EDIT_CHANGED") {
      // staff confirm the new figures: that is a new save, even of the same changes and total
      attempt.current = null;
      const { preview } = said;
      if (preview !== undefined && preview.orderVersion === orderVersion) {
        setShown({ basis: outcome.basis, status: "ok", preview });
      } else {
        setLock({ said: "moved", reload: true });
        target = reloadId;
      }
    } else if (said.code === "ORDER_EDIT_MISMATCH") {
      setLock({ said, reload: true });
      target = reloadId;
    } else if (said.code === "ORDER_NOT_EDITABLE") {
      setLock({ said, reload: false });
    } else if (said.shortages !== undefined) {
      const { shortages } = said;
      setShown((before) =>
        before?.status === "ok" ? { ...before, preview: { ...before.preview, shortages } } : before,
      );
    }
    if (said.fields?.includes("shippingMinor")) target = feeId;
    if (said.fields?.includes("reason")) target = reasonFieldId;
    if (refusesDiscount(said)) target = discountId;
    setFocusOn({ id: target });
  }, [
    outcome,
    orderHref,
    orderVersion,
    router,
    messageId,
    reloadId,
    statusId,
    retryId,
    feeId,
    reasonFieldId,
    discountId,
  ]);

  // Enter in a field must not save a number that is still being typed.
  useEffect(() => {
    const node = form.current;
    const keepEnter = (event: KeyboardEvent) => {
      if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
    };
    node?.addEventListener("keydown", keepEnter);
    return () => node?.removeEventListener("keydown", keepEnter);
  }, []);

  // after what it names has been drawn
  useEffect(() => {
    if (focusOn !== null) document.getElementById(focusOn.id)?.focus();
  }, [focusOn]);

  const current = basis !== null && shown?.basis === basis ? shown : null;
  const preview = current?.status === "ok" ? current.preview : undefined;
  const shortages = preview?.shortages ?? [];
  const discounted = discount !== null;
  const discountRefused =
    refusesDiscount(refusal) || (current?.status === "failed" && refusesDiscount(current.refusal));
  // a lock never takes the place of "we don't know", nor of its "Try again"
  const lostSentence = lost ? k.lost : null;
  const lockSentence =
    lock === null
      ? null
      : lock.said === "moved"
        ? k.moved
        : orderEditSentence(lock.said, t, discounted);
  const message =
    lostSentence ??
    lockSentence ??
    (refusal === null ? null : orderEditSentence(refusal, t, discounted));
  /** Why Save is off; `null` when it is on. */
  const why = busy
    ? k.saving
    : saved
      ? k.saved
      : (lostSentence ??
        lockSentence ??
        (feeMinor === null
          ? k.why.fee
          : basis === null || current?.status === "nothing"
            ? k.nothing
            : current === null
              ? k.why.working
              : current.status === "failed"
                ? k.why.failed
                : shortages.length > 0
                  ? k.why.shortage
                  : null));
  const refused = (field: string) => refusal?.fields?.includes(field) === true;
  // the reason is often already on screen: it is then named, not said twice
  const reasonId = saved ? ids.status : why === message ? ids.message : ids.why;

  const touch = () => setDismissed(outcome);
  const change = (next: (before: readonly OrderEditLine[]) => readonly OrderEditLine[]) => {
    setLines(next);
    touch();
  };
  const update = (line: OrderEditLine, over: Partial<OrderEditLine>) =>
    change((before) => before.map((one) => (one.key === line.key ? { ...one, ...over } : one)));

  const send = (sent: Sent) => {
    // a preview on its way is dropped, one still waiting is never asked
    previews.current += 1;
    sending.current = true;
    last.current = sent;
    startTransition(() => dispatch(sent));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // every one of these is said under Save
    if (why !== null || sending.current || basis === null || preview === undefined) return;
    const staffReason = reason.trim();
    const total = preview.after.totalMinor;
    // not a change of the order, but part of what this attempt asks
    const tell = offered ? String(notify) : null;
    const asked = JSON.stringify([basis, staffReason, total, tell]);
    if (attempt.current?.basis !== asked) attempt.current = { basis: asked, id: newItemId() };
    const data = new FormData();
    data.set("orderId", orderId);
    data.set("attemptId", attempt.current.id);
    data.set("orderVersion", String(orderVersion));
    data.set("expectedTotalMinor", String(total));
    data.set("changes", basis);
    data.set("reason", staffReason);
    if (tell !== null) data.set("notifyCustomer", tell);
    data.set(PAGE_TENANT_FIELD, identity.tenantId ?? "");
    data.set(PAGE_PRINCIPAL_FIELD, identity.principalId ?? "");
    send({ data, basis });
  };

  const again = () => {
    if (sending.current || last.current === null) return;
    send(last.current);
  };

  const feeInvalid = feeMinor === null;

  return (
    <form
      ref={form}
      noValidate
      onSubmit={submit}
      // two fifths for the summary: two 7-digit amounts and their label fit beside each other
      className="grid gap-6 lg:grid-cols-5 [&>*]:min-w-0"
    >
      <fieldset disabled={locked} className="flex min-w-0 flex-col gap-6 lg:col-span-3">
        <Card>
          <CardHeader>
            <CardTitle as="h2">{k.products}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <OrderEditLines
              lines={lines}
              preview={preview}
              shortages={shortages}
              currency={currency}
              idOf={idOf}
              onQuantity={(line, quantity) => update(line, { quantity })}
              onRemove={(line) => {
                if (line.orderItemId === null) {
                  change((before) => before.filter((one) => one.key !== line.key));
                  setFocusOn({ id: ids.add });
                } else {
                  update(line, { removed: true });
                  setFocusOn({ id: idOf(line, "undo") });
                }
              }}
              onUndo={(line) => {
                update(line, { removed: false });
                setFocusOn({ id: ids.add });
              }}
              t={t}
              locale={locale}
            />
            <Button
              id={ids.add}
              type="button"
              variant="outline"
              className="self-start"
              onClick={() => setPicking(true)}
            >
              {k.addProduct}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="flex flex-col gap-1 pt-4 sm:pt-5">
            <Label htmlFor={ids.fee}>{k.shipping}</Label>
            <div className="flex items-center gap-2">
              <Input
                id={ids.fee}
                inputMode="decimal"
                dir="ltr"
                className="w-32"
                value={feeText}
                aria-invalid={feeInvalid || refused("shippingMinor") || undefined}
                aria-describedby={
                  feeInvalid ? ids.feeError : refused("shippingMinor") ? ids.message : undefined
                }
                onChange={(event) => {
                  setFeeText(event.target.value);
                  touch();
                }}
              />
              <bdi dir="ltr" className="text-muted-foreground text-sm">
                {currency}
              </bdi>
            </div>
            {feeInvalid && <Problem id={ids.feeError}>{fill(k.feeError, { currency })}</Problem>}
          </CardContent>
        </Card>

        {offered && (
          <OrderEditDiscountCard
            discount={discount}
            onOrder={onOrder}
            // never beside a lock, whose order is another one
            amountMinor={stopped && !lost ? undefined : preview?.customDiscount?.amountMinor}
            currency={currency}
            buttonId={ids.discount}
            errorId={ids.discountError}
            refused={discountRefused}
            onChange={(next) => {
              setDiscount(next);
              touch();
            }}
            onFocus={() => setFocusOn({ id: ids.discount })}
            t={t}
            locale={locale}
          />
        )}

        <Card>
          <CardContent className="flex flex-col gap-1 pt-4 sm:pt-5">
            <Label htmlFor={ids.reason}>{k.reason}</Label>
            <textarea
              id={ids.reason}
              rows={2}
              maxLength={ORDER_EDIT_REASON_MAX}
              dir="auto"
              value={reason}
              aria-invalid={refused("reason") || undefined}
              aria-describedby={
                refused("reason") ? `${ids.reasonHint} ${ids.message}` : ids.reasonHint
              }
              onChange={(event) => {
                setReason(event.target.value);
                touch();
              }}
              className="border-input bg-card text-foreground rounded-xl border px-3.5 py-2 text-sm"
            />
            <p id={ids.reasonHint} className="text-muted-foreground text-xs">
              {k.reasonHint}
            </p>
          </CardContent>
        </Card>
      </fieldset>

      <Card className="self-start lg:col-span-2">
        <CardHeader>
          <CardTitle as="h2" id={`${id}-summary`}>
            {k.summary}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <section
            aria-labelledby={`${id}-summary`}
            aria-live="polite"
            className="flex flex-col gap-3"
          >
            {stopped && !lost ? null : feeInvalid ? (
              <p className="text-muted-foreground text-sm">{k.why.fee}</p>
            ) : basis === null || current?.status === "nothing" ? (
              <p className="text-muted-foreground text-sm">{k.nothing}</p>
            ) : current === null ? (
              <p className="text-muted-foreground text-sm">{k.working}</p>
            ) : current.status === "failed" ? (
              <>
                <p className="text-destructive text-sm">
                  {current.refusal === null || refusesDiscount(current.refusal)
                    ? k.previewFailed
                    : orderEditSentence(current.refusal, t, discounted)}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="self-start"
                  onClick={() => {
                    setShown(null);
                    setRetries((count) => count + 1);
                    // this button goes with the failure
                    setFocusOn({ id: ids.save });
                  }}
                >
                  {k.retry}
                </Button>
              </>
            ) : (
              <>
                <OrderEditSummaryTable preview={current.preview} t={t} locale={locale} />
                <p className="text-muted-foreground text-xs">{k.promotions}</p>
                {discounted && <p className="text-muted-foreground text-xs">{k.custom.follows}</p>}
                {current.preview.stopsFulfilment && (
                  <p role="note" className="text-sm">
                    {k.stopsFulfilment}
                  </p>
                )}
              </>
            )}
          </section>

          {message !== null && (
            <div className="flex flex-col items-start gap-2">
              <p id={ids.message} role="alert" tabIndex={-1} className="text-destructive text-sm">
                {message}
              </p>
              {lock !== null &&
                (lock.reload ? (
                  <Button
                    id={ids.reload}
                    type="button"
                    variant="outline"
                    onClick={() => window.location.reload()}
                  >
                    {k.reload}
                  </Button>
                ) : null)}
              {lost && (
                <Button
                  id={ids.retry}
                  type="button"
                  variant="outline"
                  aria-disabled={busy || undefined}
                  onClick={again}
                >
                  {k.retry}
                </Button>
              )}
              {(lost || lock !== null) && (
                <Button asChild variant="ghost">
                  <Link href={orderHref}>{k.viewOrder}</Link>
                </Button>
              )}
            </div>
          )}

          <p id={ids.status} role="status" tabIndex={-1} className={saved ? "text-sm" : "sr-only"}>
            {saved ? k.saved : ""}
          </p>
          {offered && (
            <div className="flex flex-col gap-1">
              <CheckboxRow
                label={k.notify}
                checked={notify}
                disabled={locked}
                aria-describedby={ids.notifyHint}
                onChange={(event) => {
                  setNotify(event.target.checked);
                  touch();
                }}
              />
              <p id={ids.notifyHint} className="text-muted-foreground text-xs">
                {k.notifyHint}
              </p>
            </div>
          )}
          <Button
            id={ids.save}
            type="submit"
            aria-disabled={why !== null || undefined}
            aria-describedby={why === null ? undefined : reasonId}
            className="aria-disabled:opacity-50"
          >
            {busy ? k.saving : k.save}
          </Button>
          {why !== null && reasonId === ids.why && (
            <p id={ids.why} className="text-muted-foreground text-xs">
              {why}
            </p>
          )}
        </CardContent>
      </Card>

      {picking && (
        <DraftProductPicker
          initialQuery=""
          onAdd={(picked) => {
            if (picked.variantId === null) return;
            const { variantId } = picked;
            change((before) => addPicked(before, { ...picked, variantId }, MAX_QUANTITY));
          }}
          onClose={() => {
            setPicking(false);
            setFocusOn({ id: ids.add });
          }}
          t={t}
          locale={locale}
        />
      )}
    </form>
  );
}
