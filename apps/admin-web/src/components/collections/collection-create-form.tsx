"use client";

import { useActionState, useId, useState } from "react";
import { Button, Card, CardContent, Input, Label } from "@platform/ui";
import { createCollectionAction } from "@/app/collections/actions";
import { useKeptForm } from "@/components/use-kept-form";
import { useTypedBeforeReady } from "@/components/use-typed-before-ready";
import { WakeWhilePending } from "@/components/wake-while-pending";
import type { FormState } from "@/lib/api/mutation";
import { suggestHandle } from "@/lib/suggest-handle";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: FormState = { status: "idle" };

/**
 * Title + Handle. The Handle follows the title (`suggestHandle`, also for an Arabic one) until the
 * merchant types in it themselves. Saving creates the collection and opens it.
 */
export function CollectionCreateForm({ t }: { readonly t: Dictionary }) {
  const k = t.collections.form;
  const [state, formAction, isPending] = useActionState(createCollectionAction, INITIAL_STATE);
  const form = useKeptForm(formAction, state);
  const formId = useId();
  const [title, setTitle] = useState("");
  /** What staff typed in the handle box; `null` while the handle follows the title. */
  const [typed, setTyped] = useState<string | null>(null);
  const handle = typed ?? suggestHandle("collection", title);
  useTypedBeforeReady(form.ref, { name: setTitle, slug: setTyped }, (box) =>
    suggestHandle("collection", box("name")),
  );
  const fieldErrors = state.status === "error" ? state.fieldErrors : {};
  const nameError = fieldErrors["name"];
  const slugError = fieldErrors["slug"];

  return (
    <form action={formAction} {...form} className="flex flex-col gap-4">
      <WakeWhilePending pending={isPending} />
      <Card>
        <CardContent className="flex flex-col gap-4 pt-5">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${formId}-name`}>{k.title}</Label>
            <Input
              id={`${formId}-name`}
              name="name"
              dir="auto"
              autoComplete="off"
              maxLength={255}
              value={title}
              readOnly={isPending}
              aria-invalid={nameError !== undefined || undefined}
              aria-describedby={nameError !== undefined ? `${formId}-name-error` : undefined}
              onChange={(event) => setTitle(event.target.value)}
            />
            {nameError !== undefined && (
              <p id={`${formId}-name-error`} className="text-destructive text-sm">
                {nameError}
              </p>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${formId}-slug`}>{k.handle}</Label>
            <Input
              id={`${formId}-slug`}
              name="slug"
              dir="ltr"
              autoComplete="off"
              maxLength={255}
              value={handle}
              readOnly={isPending}
              className="text-start"
              aria-invalid={slugError !== undefined || undefined}
              aria-describedby={
                slugError !== undefined
                  ? `${formId}-slug-hint ${formId}-slug-error`
                  : `${formId}-slug-hint`
              }
              onChange={(event) => setTyped(event.target.value)}
              onBlur={() => setTyped((now) => (now === "" ? null : now))}
            />
            <p id={`${formId}-slug-hint`} className="text-muted-foreground text-sm">
              {k.handleHint}
            </p>
            {slugError !== undefined && (
              <p id={`${formId}-slug-error`} className="text-destructive text-sm">
                {slugError}
              </p>
            )}
          </div>
          {state.status === "error" && Object.keys(fieldErrors).length === 0 && (
            <p role="alert" className="text-destructive text-sm">
              {state.message}
            </p>
          )}
        </CardContent>
      </Card>
      <div className="flex justify-end">
        <Button type="submit" loading={isPending} disabled={isPending}>
          {isPending ? k.saving : k.save}
        </Button>
      </div>
    </form>
  );
}
