"use client";

import {
  startTransition,
  useActionState,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import { AlertTriangleIcon, MinusIcon, PlusIcon } from "lucide-react";
import { Button, Input } from "@platform/ui";
import {
  createFulfillmentAction,
  type CreateFulfillmentFormState,
} from "@/app/orders/[orderId]/fulfillment/actions";
import { FULFILLMENT_UI_VERSION, FULFILLMENT_UI_VERSION_FIELD } from "@/lib/fulfillment/ui-version";
import { fulfillmentHref } from "@/lib/orders/fulfillment-href";
import type { Dictionary } from "@/messages/en";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";

const INITIAL_STATE: CreateFulfillmentFormState = { status: "idle" };

/** One line the merchant may fulfil now. `remaining` is the SERVER'S `remainingToAllocate` — never computed here. */
export interface FulfillFormLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly remaining: number;
}

/** A whole number from 0 to `max`, or null when the text is anything else. */
function parseQuantity(text: string, max: number): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return Number.isSafeInteger(value) && value <= max ? value : null;
}

/** A whole number (no upper bound), or null when the text is anything else. */
function parseWhole(text: string): number | null {
  if (!/^\d+$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * "Fulfill items" with a quantity per line — the ONLY partial-creation path (shown when the server says
 * `supportsPartialFulfillment`). Every line starts at the server's remaining number and can go no higher
 * (`max`); a line at 0 is simply not submitted, and a selection with nothing in it is a visible validation
 * error, never a silent no-op. The server stays the judge: the action re-reads the capability and the API
 * refuses anything over capacity.
 *
 * The draft lives HERE and is submitted with `onSubmit` + an explicit `FormData` + `startTransition`, not the
 * native form action: React 19 resets native controls after an action resolves — even a refused one — and a
 * refused create must keep every quantity the merchant chose. One request at a time (a synchronous guard),
 * and a created fulfilment is opened by the id the action returned, never "the newest".
 *
 * One press, one creation: after a success the whole form stays locked while the navigation is on its way (the
 * refreshed offer may still have capacity). Cancel is the only reset; a form opened again starts a new creation.
 *
 * The action revalidates the order page before it answers, so the host re-renders with the NEW facts while this
 * form still owns the request, the refusal and the draft: a whole-remaining success leaves nothing to fulfil, a
 * competing allocation may leave no capacity. `eligible` (the host's latest read) therefore gates only STARTING a
 * request; the form stays mounted for as long as it is open — keeping its submitted rows, its draft and its
 * result (the success navigation, the refusal) — until it is explicitly dismissed.
 *
 * What was SUBMITTED is never rewritten by a refresh, even one that leaves creation allowed (a competing
 * allocation that took only part of the capacity): at submit the form captures every row and quantity (untouched
 * defaults included) and keeps showing exactly those until Dismiss/Cancel. Refreshed facts only update each row's
 * "of N remaining" hint and limit, and a submitted quantity above the refreshed remaining is flagged on its own
 * field — the merchant edits it (or the row) before the next request, which is checked against the LIVE limit.
 */
export function FulfillItemsForm({
  orderId,
  lines: latestLines,
  eligible = true,
  t,
}: {
  readonly orderId: string;
  /** The lines the host's latest read offers; ignored (the last offered snapshot is kept) once `eligible` is false. */
  readonly lines: readonly FulfillFormLine[];
  /** A NEW request may start (the host's latest read says a create is allowed, in partial mode, to someone who may). */
  readonly eligible?: boolean;
  readonly t: Dictionary;
}) {
  const copy = t.fulfilItemsForm;
  // Before anything is submitted the rows follow the host's reads (and stay as last offered once creation closes).
  const signature = JSON.stringify(latestLines);
  const [held, setHeld] = useState({ signature, lines: latestLines });
  if (eligible && held.signature !== signature) setHeld({ signature, lines: latestLines });
  const router = useRouter();
  const [state, formAction, isPending] = useActionState(createFulfillmentAction, INITIAL_STATE);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Readonly<Record<string, string>>>({});
  // The rows the merchant SUBMITTED (every row, defaults included): from the first submit until Dismiss/Cancel
  // they are the rows on screen, with their quantities in `draft`, whatever the refreshed offer says.
  const [submittedRows, setSubmittedRows] = useState<readonly FulfillFormLine[] | null>(null);
  const [lineErrors, setLineErrors] = useState<Readonly<Record<string, string>>>({});
  const [banner, setBanner] = useState<string | null>(null);
  const [dismissedState, setDismissedState] = useState<typeof state | null>(null);
  const dispatched = useRef(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const formId = useId();
  const bannerId = `${formId}-banner`;

  // The refreshed server facts only update each submitted row's `remaining` (its hint and its limit for the NEXT
  // request); a row the server no longer offers stays, at 0 remaining — it is never rewritten or dropped.
  const lines: readonly FulfillFormLine[] =
    submittedRows === null
      ? eligible
        ? latestLines
        : held.lines
      : submittedRows.map((row) => ({
          ...row,
          remaining:
            latestLines.find((offered) => offered.orderItemRef === row.orderItemRef)?.remaining ??
            0,
        }));

  const quantityOf = (line: FulfillFormLine): string =>
    draft[line.orderItemRef] ?? String(line.remaining);
  /**
   * A submitted quantity that the refreshed facts no longer allow. Flagged once the request has settled with a
   * refusal — not while it is in flight and not after a success (its own allocation naturally lowers the remaining).
   */
  const exceedsRemaining = (line: FulfillFormLine): boolean => {
    if (submittedRows === null || isPending || state.status !== "error") return false;
    const whole = parseWhole(quantityOf(line));
    return whole !== null && whole > line.remaining;
  };
  const total = lines.reduce(
    (sum, line) =>
      sum +
      ((submittedRows === null
        ? parseQuantity(quantityOf(line), line.remaining)
        : parseWhole(quantityOf(line))) ?? 0),
    0,
  );

  // The action answered: a created fulfilment is opened by ITS id; a refusal stays with the draft intact.
  useEffect(() => {
    if (state.status === "success") {
      router.push(fulfillmentHref(orderId, state.fulfillmentOrderId, "partial"));
    }
  }, [state, router, orderId]);

  // The one-request guard is released only when the request has settled without a creation, in the same commit that
  // shows the answer: a passive effect runs later, and a retry pressed in between would be ignored without a word.
  useLayoutEffect(() => {
    if (!isPending && state.status !== "success") dispatched.current = false;
  }, [isPending, state]);
  /** What is on screen was created: nothing more is sent from this form until it is closed. */
  const created = state.status === "success" && dismissedState !== state;

  const fieldId = (line: FulfillFormLine) => `${formId}-${line.orderItemRef}`;

  const setQuantity = (line: FulfillFormLine, text: string) => {
    setDraft((previous) => ({ ...previous, [line.orderItemRef]: text }));
    setLineErrors((previous) => {
      if (previous[line.orderItemRef] === undefined) return previous;
      const { [line.orderItemRef]: _removed, ...rest } = previous;
      return rest;
    });
    setBanner(null);
  };

  const step = (line: FulfillFormLine, delta: number) => {
    const current = parseWhole(quantityOf(line)) ?? 0;
    setQuantity(line, String(Math.min(line.remaining, Math.max(0, current + delta))));
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!eligible || dispatched.current || isPending || created) return;

    const errors: Record<string, string> = {};
    const chosen: { readonly line: FulfillFormLine; readonly quantity: number }[] = [];
    for (const line of lines) {
      const quantity = parseQuantity(quantityOf(line), line.remaining);
      if (quantity === null) {
        errors[line.orderItemRef] = copy.quantityInvalid.replace("{max}", String(line.remaining));
      } else if (quantity > 0) {
        chosen.push({ line, quantity });
      }
    }
    setLineErrors(errors);
    const firstBad = lines.find((line) => errors[line.orderItemRef] !== undefined);
    if (firstBad !== undefined) {
      setBanner(null);
      document.getElementById(fieldId(firstBad))?.focus();
      return;
    }
    if (chosen.length === 0) {
      // An empty selection is a validation error with a visible message — never a button that does nothing.
      setBanner(copy.nothingSelected);
      const first = lines[0];
      if (first !== undefined) document.getElementById(fieldId(first))?.focus();
      return;
    }

    setBanner(null);
    dispatched.current = true;
    // Capture exactly what is being submitted — every row, untouched defaults written out — so no later refresh
    // of the offer can change or remove it (see the doc above).
    setSubmittedRows(lines);
    setDraft(Object.fromEntries(lines.map((line) => [line.orderItemRef, quantityOf(line)])));
    setDismissedState(null);
    const data = new FormData();
    data.set("orderRef", orderId);
    data.set(FULFILLMENT_UI_VERSION_FIELD, FULFILLMENT_UI_VERSION);
    data.set("partial", "1");
    for (const { line, quantity } of chosen) {
      const ref = line.orderItemRef;
      data.append("includeItem", ref);
      data.set(`productRef_${ref}`, line.productRef);
      data.set(`orderItemRef_${ref}`, ref);
      if (line.variantRef !== null) data.set(`variantRef_${ref}`, line.variantRef);
      data.set(`quantity_${ref}`, String(quantity));
    }
    startTransition(() => formAction(data));
  };

  const close = () => {
    setOpen(false);
    setBanner(null);
    setLineErrors({});
    // The explicit end of the submitted draft and of the refusal that came with it.
    setSubmittedRows(null);
    setDraft({});
    setDismissedState(state);
    dispatched.current = false;
    // The panel is about to unmount with the focus inside it: hand it back to the control that opened it — or,
    // when no new request may start, to the card's stable heading.
    requestAnimationFrame(() =>
      (toggle.current ?? document.getElementById(ORDER_FULFILLMENT_HEADING_ID))?.focus(),
    );
  };

  if (!open) {
    if (!eligible) return null;
    return (
      <Button
        ref={toggle}
        type="button"
        className="self-start"
        aria-expanded={false}
        aria-controls={formId}
        onClick={() => setOpen(true)}
      >
        {copy.open}
      </Button>
    );
  }

  const refusal = state.status === "error" && dismissedState !== state ? state.message : null;
  const locked = isPending || !eligible || created;

  return (
    <form
      id={formId}
      noValidate
      onSubmit={submit}
      aria-labelledby={`${formId}-title`}
      className="border-border flex flex-col gap-4 rounded-xl border p-4"
    >
      <p id={`${formId}-title`} className="text-sm font-medium">
        {copy.title}
      </p>
      <ul className="flex flex-col gap-3">
        {lines.map((line) => {
          // A submitted quantity the refreshed facts no longer allow is flagged beside its own field.
          const error =
            lineErrors[line.orderItemRef] ??
            (exceedsRemaining(line)
              ? copy.quantityInvalid.replace("{max}", String(line.remaining))
              : undefined);
          const value = quantityOf(line);
          const parsed = parseWhole(value);
          return (
            <li key={line.orderItemRef} className="flex flex-wrap items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  <bdi dir="auto">{line.name}</bdi>
                </p>
                {line.variantTitle !== null && (
                  <p className="text-muted-foreground text-sm">
                    <bdi dir="auto">{line.variantTitle}</bdi>
                  </p>
                )}
              </div>
              <div className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    aria-label={copy.decrease}
                    disabled={locked || (parsed ?? 0) <= 0}
                    onClick={() => step(line, -1)}
                  >
                    <MinusIcon aria-hidden="true" />
                  </Button>
                  <Input
                    id={fieldId(line)}
                    type="text"
                    inputMode="numeric"
                    dir="ltr"
                    autoComplete="off"
                    className="w-16 text-center tabular-nums"
                    value={value}
                    disabled={locked}
                    aria-label={copy.quantityLabel.replace("{name}", line.name)}
                    aria-invalid={error !== undefined || undefined}
                    aria-describedby={error !== undefined ? `${fieldId(line)}-error` : undefined}
                    onChange={(event) => setQuantity(line, event.target.value)}
                  />
                  <Button
                    type="button"
                    size="icon"
                    variant="outline"
                    aria-label={copy.increase}
                    disabled={locked || (parsed ?? 0) >= line.remaining}
                    onClick={() => step(line, 1)}
                  >
                    <PlusIcon aria-hidden="true" />
                  </Button>
                </div>
                <span className="text-muted-foreground text-xs">
                  {copy.ofRemaining.replace("{remaining}", String(line.remaining))}
                </span>
                {error !== undefined && (
                  <p id={`${fieldId(line)}-error`} className="text-destructive text-xs">
                    {error}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <p className="text-muted-foreground text-sm" aria-live="polite">
        {copy.selectedUnits.replace("{count}", String(total))}
      </p>
      {banner !== null && (
        <p
          id={bannerId}
          role="alert"
          className="text-destructive flex items-center gap-1.5 text-sm"
        >
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {banner}
        </p>
      )}
      {refusal !== null && (
        <p role="alert" className="text-destructive flex items-center gap-1.5 text-sm">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {refusal}
        </p>
      )}
      {!eligible && state.status !== "success" && (
        <p role="note" className="text-muted-foreground text-sm">
          {copy.unavailableNow}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" loading={isPending} disabled={locked}>
          {isPending ? copy.submitting : copy.submit}
        </Button>
        <Button type="button" variant="outline" disabled={isPending} onClick={close}>
          {eligible ? copy.cancel : copy.dismiss}
        </Button>
      </div>
    </form>
  );
}
