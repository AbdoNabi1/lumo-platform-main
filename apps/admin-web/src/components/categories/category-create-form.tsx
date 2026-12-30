"use client";

import { useActionState, useEffect, useId, useState } from "react";
import { CheckIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { createCategoryAction } from "@/app/categories/actions";
import type { CategoryDto } from "@/lib/api/categories";
import { useKeptForm } from "@/components/use-kept-form";
import { useTypedBeforeReady } from "@/components/use-typed-before-ready";
import { WakeWhilePending } from "@/components/wake-while-pending";
import type { FormState } from "@/lib/api/mutation";
import { suggestHandle } from "@/lib/suggest-handle";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: FormState = { status: "idle" };

/**
 * Inline create form for the Categories list screen (T5.7). `parentId` is a `<select>` populated
 * from the categories already on the current page — a full tree picker is explicitly out of scope
 * per the brief ("do not build a tree widget"). `categories` is `null` when the list could not be
 * read.
 */
export function CategoryCreateForm({
  categories,
  t,
}: {
  readonly categories: readonly CategoryDto[] | null;
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(createCategoryAction, INITIAL_STATE);
  const form = useKeptForm(formAction, state);
  const [name, setName] = useState("");
  /** What staff typed in the handle box; `null` while the handle follows the name. */
  const [typed, setTyped] = useState<string | null>(null);
  const [parentId, setParentId] = useState("");
  const slug = typed ?? suggestHandle("category", name, { scope: parentId });
  useTypedBeforeReady(form.ref, { name: setName, slug: setTyped, parentId: setParentId }, (box) =>
    suggestHandle("category", box("name"), { scope: box("parentId") }),
  );
  /** The last list that was read: a failed read does not take the parents away. */
  const [known, setKnown] = useState(categories);
  if (categories !== null && categories !== known) setKnown(categories);
  /** The chosen parent as last listed: a fresh list, one page long, may no longer hold it. */
  const [chosen, setChosen] = useState<CategoryDto>();
  const listed = known?.find((category) => category.id === parentId);
  if (listed !== undefined && listed !== chosen) setChosen(listed);
  useEffect(() => {
    if (state.status !== "success") return;
    setName("");
    setTyped(null);
    setParentId("");
  }, [state]);
  const formId = useId();
  const fieldErrors = state.status === "error" ? state.fieldErrors : {};

  // No list was ever read: the parents are unknown, and "No parent" alone is not the choice.
  if (known === null) return null;
  // A select whose value has no option sends an empty parent, and the category lands at the root.
  const parents =
    listed === undefined && chosen !== undefined && chosen.id === parentId
      ? [...known, chosen]
      : known;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.categoryCreateForm.title}</CardTitle>
      </CardHeader>
      <CardContent>
        <form action={formAction} {...form} className="flex flex-wrap items-end gap-3">
          <WakeWhilePending pending={isPending} />
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${formId}-name`}>{t.categoryCreateForm.name}</Label>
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
            <Label htmlFor={`${formId}-slug`}>{t.categoryCreateForm.slug}</Label>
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
              placeholder={t.categoryCreateForm.slugHint}
              aria-invalid={fieldErrors["slug"] !== undefined || undefined}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${formId}-parentId`}>{t.categoryCreateForm.parentId}</Label>
            <select
              id={`${formId}-parentId`}
              name="parentId"
              autoComplete="off"
              className="border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 rounded-xl border px-3.5 text-sm transition-colors ease-out"
              value={parentId}
              disabled={isPending}
              onChange={(event) => setParentId(event.target.value)}
            >
              <option value="">{t.categoryCreateForm.parentIdNone}</option>
              {parents.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" loading={isPending} disabled={isPending}>
            {isPending ? t.categoryCreateForm.submitting : t.categoryCreateForm.submit}
          </Button>
          {state.status === "success" && (
            <p role="status" className="text-muted-foreground flex items-center gap-1 text-xs">
              <CheckIcon aria-hidden="true" className="size-3.5" />
              {t.categoryRowActions.saved}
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
