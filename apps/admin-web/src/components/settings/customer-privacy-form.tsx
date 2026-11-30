"use client";

import { startTransition, useActionState, useState, type FormEvent } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { saveCustomerPrivacyAction } from "@/app/settings/customer-privacy/actions";
import { Switch } from "@/components/products/editor/controls";
import type { TrackingSettingsDto } from "@/lib/api/tracking-settings";
import type { TrackingSettingsFormState } from "@/lib/tracking-settings-model";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: TrackingSettingsFormState = { status: "idle" };

/**
 * Settings → Customer privacy: the cookie notice switch, and the consent policy as a read-only line
 * (nothing to choose yet; the policy goes back to the API exactly as loaded). Save sends the version the
 * form holds; a stale one is a 409 and the form then shows the newer settings the page was refreshed with.
 * Without permission to change settings the switch and Save are disabled and a note says why.
 */
export function CustomerPrivacyForm({
  settings,
  canEdit,
  t,
}: {
  readonly settings: TrackingSettingsDto;
  readonly canEdit: boolean;
  readonly t: Dictionary;
}) {
  const copy = t.customerPrivacySettings;
  const [state, formAction, isPending] = useActionState(saveCustomerPrivacyAction, INITIAL_STATE);

  // The newest settings known: what the page loaded, or a save's answer when that is newer. A newer
  // version replaces what was toggled (someone else saved; the page was refreshed after a refusal).
  const base =
    state.status === "success" && state.settings.version > settings.version
      ? state.settings
      : settings;
  const [draft, setDraft] = useState({ enabled: base.cookieNoticeEnabled, version: base.version });
  if (draft.version !== base.version) {
    setDraft({ enabled: base.cookieNoticeEnabled, version: base.version });
  }
  const dirty = draft.enabled !== base.cookieNoticeEnabled;
  const noticeOnly = base.consentPolicy === "notice_only";

  // Not `<form action={…}>`: React 19 resets a form after such an action, and the reset puts a controlled
  // checkbox back to the value it first rendered with, leaving it out of step with what the form holds.
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    startTransition(() => formAction(data));
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <input type="hidden" name="expectedVersion" value={base.version} />
      <input type="hidden" name="consentPolicy" value={base.consentPolicy} />

      {canEdit ? null : (
        <p role="note" className="text-muted-foreground text-sm">
          {copy.readOnly}
        </p>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{copy.noticeTitle}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1">
          <Switch
            label={copy.noticeLabel}
            name="cookieNoticeEnabled"
            checked={draft.enabled}
            disabled={!canEdit}
            aria-describedby="cookie-notice-hint"
            onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
            className="font-medium"
          />
          <p id="cookie-notice-hint" className="text-muted-foreground text-sm">
            {copy.noticeHint}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{copy.policyTitle}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-1">
          <p className="text-sm">
            <span className="text-muted-foreground">{copy.policyLabel}: </span>
            <span className="font-medium">
              {noticeOnly ? copy.policyNoticeOnly : copy.policyOther}
            </span>
          </p>
          <p className="text-muted-foreground text-sm">
            {noticeOnly ? copy.policyNoticeOnlyHint : copy.policyOtherHint}
          </p>
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {state.status === "error" && (
          <p role="alert" className="text-destructive me-auto text-sm">
            {state.message}
          </p>
        )}
        {state.status === "success" && !dirty && (
          <p role="status" className="text-muted-foreground me-auto text-sm">
            {copy.saved}
          </p>
        )}
        {dirty && <span className="text-muted-foreground text-sm">{copy.unsaved}</span>}
        <Button type="submit" loading={isPending} disabled={!canEdit || !dirty || isPending}>
          {isPending ? copy.saving : copy.save}
        </Button>
      </div>
    </form>
  );
}
