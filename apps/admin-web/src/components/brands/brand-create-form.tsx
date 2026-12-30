"use client";

import { useActionState, useEffect, useId, useState } from "react";
import { CheckIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { createBrandAction } from "@/app/brands/actions";
import { useKeptForm } from "@/components/use-kept-form";
import { useTypedBeforeReady } from "@/components/use-typed-before-ready";
import { WakeWhilePending } from "@/components/wake-while-pending";
import type { FormState } from "@/lib/api/mutation";
import { suggestHandle } from "@/lib/suggest-handle";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: FormState = { status: "idle" };

export function BrandCreateForm({ t }: { readonly t: Dictionary }) {
  const [state, formAction, isPending] = useActionState(createBrandAction, INITIAL_STATE);
  const form = useKeptForm(formAction, state);
  const [name, setName] = useState("");
  /** What staff typed in the handle box; `null` while the handle follows the name. */
  const [typed, setTyped] = useState<string | null>(null);
  const slug = typed ?? suggestHandle("brand", name);
  useTypedBeforeReady(form.ref, { name: setName, slug: setTyped }, (box) =>
    suggestHandle("brand", box("name")),
  );
  useEffect(() => {
    if (state.status !== "success") return;
    setName("");
    setTyped(null);
  }, [state]);
  const formId = useId();
  const fieldErrors = state.status === "error" ? state.fieldErrors : {};

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.brandCreateForm.title}</CardTitle>
      </CardHeader>
      <CardContent>
        <form action={formAction} {...form} className="flex flex-wrap items-end gap-3">
          <WakeWhilePending pending={isPending} />
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${formId}-name`}>{t.brandCreateForm.name}</Label>
            <Input
              id={`${formId}-name`}
              name="name"
              dir="auto"
              autoComplete="off"
              value={name}
              readOnly={isPending}
              onChange={(event) => setName(event.target.value)}
              className="h-9 w-48"
              aria-invalid={fieldErrors["name"] !== undefined || undefined}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${formId}-slug`}>{t.brandCreateForm.slug}</Label>
            <Input
              id={`${formId}-slug`}
              name="slug"
              dir="ltr"
              autoComplete="off"
              value={slug}
              readOnly={isPending}
              onChange={(event) => setTyped(event.target.value)}
              onBlur={() => setTyped((now) => (now === "" ? null : now))}
              className="h-9 w-48"
              placeholder={t.brandCreateForm.slugHint}
              aria-invalid={fieldErrors["slug"] !== undefined || undefined}
            />
          </div>
          <Button type="submit" loading={isPending} disabled={isPending}>
            {isPending ? t.brandCreateForm.submitting : t.brandCreateForm.submit}
          </Button>
          {state.status === "success" && (
            <p role="status" className="text-muted-foreground flex items-center gap-1 text-xs">
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {t.brandRowActions.saved}
            </p>
          )}
        </form>
        {state.status === "error" && (
          <p role="alert" className="text-destructive mt-2 text-xs">
            {state.message}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
