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
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
} from "@platform/ui";
import { markFulfillmentShippedAction } from "@/app/orders/[orderId]/fulfillment/actions";
import {
  MARK_SHIPPED_FIELD_ORDER,
  MARK_SHIPPED_LIMITS,
  validateMarkShippedInput,
  type MarkShippedField,
} from "@/lib/fulfillment/mark-shipped-input";
import { FULFILLMENT_UI_VERSION, FULFILLMENT_UI_VERSION_FIELD } from "@/lib/fulfillment/ui-version";
import type { FormState } from "@/lib/api/mutation";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: FormState = { status: "idle" };
const EMPTY_DRAFT: Readonly<Record<MarkShippedField, string>> = {
  carrierName: "",
  trackingNumber: "",
  trackingUrl: "",
};

type FieldErrors = Readonly<Partial<Record<MarkShippedField, string>>>;

function knownFieldErrors(raw: Readonly<Record<string, string>>): FieldErrors {
  const known: Partial<Record<MarkShippedField, string>> = {};
  for (const field of MARK_SHIPPED_FIELD_ORDER) {
    const message = raw[field];
    if (message !== undefined) known[field] = message;
  }
  return known;
}

/**
 * "Mark as shipped": the merchant hands the parcel to a courier themself. Three optional facts (carrier,
 * tracking number, tracking link — nothing is generated for them), then `markFulfillmentShippedAction`. It
 * contacts no carrier and creates no label.
 *
 * Behaviour (wave 3b-1b, Sol review 3 #9) — it does not lean on `MarkPaidDialog` for guarantees that one
 * lacks:
 * - a real described Dialog: title, a description with the help AND the honest stock note, initial focus
 *   on Cancel, focus trapped while open, Escape / Cancel close it even while a request is in flight;
 * - the request is owned HERE, outside the dialog content: closing the dialog does not cancel it, a
 *   second dispatch is impossible while one runs (the button, the trigger and a synchronous guard all
 *   refuse), and its completion is handled only by the submission this component dispatched;
 * - the draft lives here too and is submitted with `onSubmit` + an explicit `FormData` +
 *   `startTransition(formAction)` — not the native form action, which resets the inputs — so a refused
 *   save keeps every typed value;
 * - per-field validation (length, http/https link) shows beside the field and moves focus to the first
 *   bad one before anything is dispatched;
 * - on success the dialog closes, "Marked as shipped" is announced, the trigger goes away (the page
 *   re-reads and drops this control) and focus moves to `focusAfterSuccessId` — a control that stays
 *   mounted — so it is never lost to the body when the action UI disappears.
 */
export function MarkShippedDialog({
  orderId,
  fulfillmentOrderId,
  focusAfterSuccessId,
  eligible = true,
  onLiveChange,
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  /** The id of an element that stays on the page after the hand-off (a heading with `tabIndex={-1}`). */
  readonly focusAfterSuccessId: string;
  /**
   * Whether the LATEST read of the page still allows a NEW hand-off (permission, order and fulfillment
   * status, all decided on the server). It gates only starting an operation: an operation that is
   * already open, in flight, refused or recorded stays here — the page's re-read after any outcome must
   * not take the owner of that operation away. Ineligible and idle, this renders nothing.
   */
  readonly eligible?: boolean;
  /** Tells the parent whether this owner still has something to show or finish (keep it mounted). */
  readonly onLiveChange?: (live: boolean) => void;
  readonly t: Dictionary;
}) {
  const copy = t.fulfillmentLifecycle;
  const [state, formAction, isPending] = useActionState(
    markFulfillmentShippedAction,
    INITIAL_STATE,
  );
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Readonly<Record<MarkShippedField, string>>>(EMPTY_DRAFT);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [refusal, setRefusal] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  // The last result already handled, so a re-render with the same result never handles it twice. It is
  // state (not a ref) so a result that has arrived but is not handled yet still counts as "live".
  const [handled, setHandled] = useState<FormState>(INITIAL_STATE);
  const formId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  // Set the instant this component dispatches; cleared when ITS result is handled.
  const dispatched = useRef(false);
  // Whether the trigger is the element that currently holds focus (see the hand-off effect below).
  const triggerHadFocus = useRef(false);

  const fieldId = (field: MarkShippedField) => `${formId}-${field}`;

  // Something is open, in flight, arrived-but-unhandled, refused or recorded: the owner must stay.
  const live = open || isPending || state !== handled || refusal !== null || done;
  // A refusal that made the hand-off ineligible cannot be retried; it is shown until it is dismissed.
  const blocked = !eligible && refusal !== null;

  useEffect(() => {
    onLiveChange?.(live);
  }, [live, onLiveChange]);

  useEffect(() => {
    if (state === handled || !dispatched.current) return;
    setHandled(state);
    dispatched.current = false;

    if (state.status === "success") {
      setDraft(EMPTY_DRAFT);
      setFieldErrors({});
      setRefusal(null);
      setDone(true);
      setOpen(false);
      return;
    }
    if (state.status === "error") {
      const errors = knownFieldErrors(state.fieldErrors);
      setFieldErrors(errors);
      setRefusal(state.message);
      const first = MARK_SHIPPED_FIELD_ORDER.find((field) => errors[field] !== undefined);
      if (first !== undefined && open) document.getElementById(`${formId}-${first}`)?.focus();
    }
  }, [state, handled, open, formId]);

  // The hand-off is recorded: the trigger is about to disappear with the page's re-read, so focus
  // moves to a control that stays (the focus the closing dialog would hand to the trigger is refused below).
  useEffect(() => {
    if (done) document.getElementById(focusAfterSuccessId)?.focus();
  }, [done, focusAfterSuccessId]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // `blocked`: the last save was refused and the page now says a new hand-off is not allowed.
    if (dispatched.current || isPending || blocked) return;

    const checked = validateMarkShippedInput(draft);
    if (!checked.ok) {
      const errors: Partial<Record<MarkShippedField, string>> = {};
      for (const field of MARK_SHIPPED_FIELD_ORDER) {
        const problem = checked.errors[field];
        if (problem === undefined) continue;
        errors[field] =
          problem === "tooLong"
            ? copy.errorFieldTooLong.replace("{max}", String(MARK_SHIPPED_LIMITS[field]))
            : copy.errorTrackingUrl;
      }
      setFieldErrors(errors);
      setRefusal(null);
      const first = MARK_SHIPPED_FIELD_ORDER.find((field) => errors[field] !== undefined);
      if (first !== undefined) document.getElementById(fieldId(first))?.focus();
      return;
    }

    dispatched.current = true;
    setFieldErrors({});
    setRefusal(null);
    const data = new FormData();
    data.set("orderId", orderId);
    data.set("fulfillmentOrderId", fulfillmentOrderId);
    data.set(FULFILLMENT_UI_VERSION_FIELD, FULFILLMENT_UI_VERSION);
    for (const field of MARK_SHIPPED_FIELD_ORDER) {
      const value = checked.value[field];
      if (value !== undefined) data.set(field, value);
    }
    startTransition(() => formAction(data));
  };

  const edit = (field: MarkShippedField, value: string) => {
    setDraft((previous) => ({ ...previous, [field]: value }));
    setFieldErrors((previous) => {
      if (previous[field] === undefined) return previous;
      const { [field]: _removed, ...rest } = previous;
      return rest;
    });
  };

  // The merchant has read the refusal of a hand-off that can no longer be retried: retire it and put
  // focus on a control that stays (the Dismiss button is about to go).
  const dismissRefusal = () => {
    setRefusal(null);
    setFieldErrors({});
    setDraft(EMPTY_DRAFT);
    document.getElementById(focusAfterSuccessId)?.focus();
  };

  const hasFieldErrors = MARK_SHIPPED_FIELD_ORDER.some((field) => fieldErrors[field] !== undefined);

  const inputs: readonly {
    readonly field: MarkShippedField;
    readonly label: string;
    readonly dir: "auto" | "ltr";
    readonly type: "text" | "url";
    readonly placeholder?: string;
  }[] = [
    { field: "carrierName", label: copy.carrierName, dir: "auto", type: "text" },
    { field: "trackingNumber", label: copy.trackingNumber, dir: "auto", type: "text" },
    {
      field: "trackingUrl",
      label: copy.trackingUrl,
      dir: "ltr",
      type: "url",
      placeholder: copy.trackingUrlPlaceholder,
    },
  ];

  const showTrigger = !done && (eligible || isPending);

  // The dialog was dismissed while the request ran, so focus sits on the busy trigger. If the settled
  // refusal makes the hand-off ineligible, that trigger goes away and the browser would drop focus to the
  // body: hand it to the surviving Dismiss button — but only when the trigger really had focus and nothing
  // else has taken it since (an unrelated control the merchant moved to is never overridden).
  useEffect(() => {
    if (showTrigger || !blocked || open || !triggerHadFocus.current) return;
    triggerHadFocus.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body) dismiss.current?.focus();
  }, [showTrigger, blocked, open]);

  // Ineligible and nothing to finish: nothing to offer. (The state above is kept either way.)
  if (!eligible && !live) return null;

  return (
    <div className="flex flex-col items-start gap-1">
      <Dialog open={open} onOpenChange={setOpen}>
        {showTrigger && (
          <DialogTrigger asChild>
            <Button
              type="button"
              size="sm"
              aria-disabled={isPending || undefined}
              className="aria-disabled:opacity-50"
              onFocus={() => {
                triggerHadFocus.current = true;
              }}
              onBlur={(event) => {
                // A blur caused by the trigger being removed (already detached) is not the merchant moving on.
                if (event.currentTarget.isConnected) triggerHadFocus.current = false;
              }}
              onClick={(event) => {
                // Pending: the one in-flight request is not reopened for a second one.
                if (isPending) event.preventDefault();
              }}
            >
              {isPending ? copy.submitting : copy.markShipped}
            </Button>
          </DialogTrigger>
        )}
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            if (done) {
              event.preventDefault();
              document.getElementById(focusAfterSuccessId)?.focus();
            } else if (blocked) {
              // No trigger to return to: the refusal's Dismiss button is the next stop.
              event.preventDefault();
              dismiss.current?.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{copy.markShippedTitle}</DialogTitle>
            <DialogDescription>
              <span className="block">{copy.markShippedHelp}</span>
              <span className="mt-2 block text-sm">{copy.markShippedStockNote}</span>
            </DialogDescription>
          </DialogHeader>
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            {inputs.map(({ field, label, dir, type, placeholder }) => {
              const error = fieldErrors[field];
              return (
                <div key={field} className="flex flex-col gap-1.5">
                  <Label htmlFor={fieldId(field)}>{label}</Label>
                  <Input
                    id={fieldId(field)}
                    name={field}
                    type={type}
                    dir={dir}
                    value={draft[field]}
                    placeholder={placeholder}
                    autoComplete="off"
                    spellCheck={false}
                    inputMode={type === "url" ? "url" : undefined}
                    aria-invalid={error !== undefined || undefined}
                    aria-describedby={error !== undefined ? `${fieldId(field)}-error` : undefined}
                    onChange={(event) => edit(field, event.target.value)}
                  />
                  {error !== undefined && (
                    <p id={`${fieldId(field)}-error`} className="text-destructive text-sm">
                      {error}
                    </p>
                  )}
                </div>
              );
            })}
            {refusal !== null && !hasFieldErrors && (
              <p role="alert" className="text-destructive text-sm">
                {refusal}
              </p>
            )}
            <DialogFooter>
              <Button ref={cancel} type="button" variant="outline" onClick={() => setOpen(false)}>
                {copy.cancel}
              </Button>
              <Button type="submit" loading={isPending} disabled={isPending || blocked}>
                {isPending ? copy.submitting : copy.submit}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {done && (
        <p role="status" className="text-sm font-medium">
          {copy.markedShipped}
        </p>
      )}
      {refusal !== null && !open && (
        <div className="flex flex-col items-start gap-1">
          <p role="alert" className="text-destructive text-xs">
            {refusal}
          </p>
          {blocked && (
            <Button
              ref={dismiss}
              type="button"
              size="sm"
              variant="outline"
              onClick={dismissRefusal}
            >
              {copy.dismissRefusal}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
