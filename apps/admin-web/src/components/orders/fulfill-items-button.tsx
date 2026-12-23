"use client";

import {
  useActionState,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useRouter } from "next/navigation";
import { AlertTriangleIcon } from "lucide-react";
import { Button } from "@platform/ui";
import {
  createFulfillmentAction,
  type CreateFulfillmentFormState,
} from "@/app/orders/[orderId]/fulfillment/actions";
import { FULFILLMENT_UI_VERSION, FULFILLMENT_UI_VERSION_FIELD } from "@/lib/fulfillment/ui-version";
import { fulfillmentHref } from "@/lib/orders/fulfillment-href";
import type { Dictionary } from "@/messages/en";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";

const INITIAL_STATE: CreateFulfillmentFormState = { status: "idle" };

/** One order line the button submits, at the quantity it submits (never an amount typed by the merchant). */
export interface FulfillLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}

/**
 * "Fulfill items" for the WHOLE-ORDER flows (no quantity choice): opens a fulfilment for exactly `lines`
 * through `createFulfillmentAction`, then goes to the page of the fulfilment it returned. `unsupported` (an
 * old API) submits every ordered line at its full quantity; `whole-order-only` submits the server's whole
 * remaining. The quantity form (`FulfillItemsForm`) is the only partial path. The action re-reads the
 * capability itself and the backend remains the judge of what is allowed.
 *
 * The action revalidates the order page before it answers, so the host re-renders with the NEW facts (a created
 * whole-remaining fulfilment leaves nothing to fulfil) while this button still owns the request and its result.
 * `eligible` (the host's latest read) therefore gates only STARTING a request: once a request has been sent the
 * component stays mounted with the lines it sent, navigates to the id the action returned, and keeps a refusal
 * visible until it is dismissed.
 *
 * One press, one creation: the lock is taken before the dispatch, held while pending and through a success until the
 * navigation takes this button away (the refreshed offer may still be eligible). A settled refusal releases it.
 */
export function FulfillItemsButton({
  orderId,
  lines: latestLines,
  mode,
  eligible = true,
  t,
}: {
  readonly orderId: string;
  /** The lines the host's latest read offers; ignored (the last offered snapshot is kept) once `eligible` is false. */
  readonly lines: readonly FulfillLine[];
  readonly mode: "unsupported" | "whole-order-only";
  /** A NEW request may start (the host's latest read says a create is allowed, to someone who may). */
  readonly eligible?: boolean;
  readonly t: Dictionary;
}) {
  const router = useRouter();
  const [state, formAction, isPending] = useActionState(createFulfillmentAction, INITIAL_STATE);
  const signature = JSON.stringify(latestLines);
  const [held, setHeld] = useState({ signature, lines: latestLines });
  if (eligible && held.signature !== signature) setHeld({ signature, lines: latestLines });
  const lines = eligible ? latestLines : held.lines;
  const [dismissed, setDismissed] = useState<typeof state | null>(null);
  const dispatched = useRef(false);
  const created = state.status === "success";
  // in the commit that shows a refusal, so an immediate retry is not ignored
  useLayoutEffect(() => {
    if (!isPending && state.status !== "success") dispatched.current = false;
  }, [isPending, state]);
  // every way of submitting comes through here: a click, Enter, requestSubmit
  const submit = (event: FormEvent<HTMLFormElement>) => {
    if (!eligible || lines.length === 0 || created || dispatched.current) event.preventDefault();
    else dispatched.current = true;
  };

  useEffect(() => {
    if (state.status === "success") {
      router.push(fulfillmentHref(orderId, state.fulfillmentOrderId, mode));
    }
  }, [state, router, orderId, mode]);

  const engaged = isPending || state.status !== "idle";
  if (!eligible && (!engaged || dismissed === state)) return null;

  return (
    <form action={formAction} onSubmit={submit} className="flex flex-col items-start gap-2">
      <input type="hidden" name="orderRef" value={orderId} />
      <input type="hidden" name={FULFILLMENT_UI_VERSION_FIELD} value={FULFILLMENT_UI_VERSION} />
      {lines.map((line) => (
        <span key={line.orderItemRef}>
          <input type="hidden" name="includeItem" value={line.orderItemRef} />
          <input type="hidden" name={`productRef_${line.orderItemRef}`} value={line.productRef} />
          <input
            type="hidden"
            name={`orderItemRef_${line.orderItemRef}`}
            value={line.orderItemRef}
          />
          {line.variantRef !== null && (
            <input type="hidden" name={`variantRef_${line.orderItemRef}`} value={line.variantRef} />
          )}
          <input type="hidden" name={`quantity_${line.orderItemRef}`} value={line.quantity} />
        </span>
      ))}
      <Button
        type="submit"
        loading={isPending}
        disabled={isPending || !eligible || lines.length === 0 || created}
      >
        {isPending ? t.orderPage.fulfillingItems : t.orderPage.fulfillItems}
      </Button>
      {state.status === "error" && (
        <p role="alert" className="text-destructive flex items-center gap-1.5 text-sm">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {state.message}
        </p>
      )}
      {!eligible && state.status === "error" && (
        <>
          <p role="note" className="text-muted-foreground text-sm">
            {t.fulfilItemsForm.unavailableNow}
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setDismissed(state);
              requestAnimationFrame(() =>
                document.getElementById(ORDER_FULFILLMENT_HEADING_ID)?.focus(),
              );
            }}
          >
            {t.fulfilItemsForm.dismiss}
          </Button>
        </>
      )}
    </form>
  );
}
