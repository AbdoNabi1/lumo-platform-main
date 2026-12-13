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
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  /** The id of an element that stays on the page after the hand-off (a heading with `tabIndex={-1}`). */
  readonly focusAfterSuccessId: string;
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
  const formId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  // Set the instant this component dispatches; cleared when ITS result is handled.
  const dispatched = useRef(false);
  // The last result already handled, so a re-render with the same result never handles it twice.
  const handled = useRef<FormState>(INITIAL_STATE);

  const fieldId = (field: MarkShippedField) => `${formId}-${field}`;

  useEffect(() => {
    if (state === handled.current || !dispatched.current) return;
    handled.current = state;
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
  }, [state, open, formId]);

  // The hand-off is recorded: the trigger is about to disappear with the page's re-read, so focus
  // moves to a control that stays (the focus the closing dialog would hand to the trigger is refused below).
  useEffect(() => {
    if (done) document.getElementById(focusAfterSuccessId)?.focus();
  }, [done, focusAfterSuccessId]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (dispatched.current || isPending) return;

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

  return (
    <div className="flex flex-col items-start gap-1">
      <Dialog open={open} onOpenChange={setOpen}>
        {!done && (
          <DialogTrigger asChild>
            <Button
              type="button"
              size="sm"
              aria-disabled={isPending || undefined}
              className="aria-disabled:opacity-50"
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
            if (!done) return;
            event.preventDefault();
            document.getElementById(focusAfterSuccessId)?.focus();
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
              <Button type="submit" loading={isPending} disabled={isPending}>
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
        <p role="alert" className="text-destructive text-xs">
          {refusal}
        </p>
      )}
    </div>
  );
}
