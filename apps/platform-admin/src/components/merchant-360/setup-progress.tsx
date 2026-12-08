import type { ReactElement } from "react";
import { Badge, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { unavailableReasonLabel } from "@/components/states/unavailable";
import type { PlatformSetupProgress, PlatformSetupStep } from "@/lib/api/platform";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

function notTrackedReason(step: PlatformSetupStep, t: Dictionary): string {
  // The theme step is never tracked (`not_tracked`); any other unknown step names why it is unknown.
  if (step.reason === null || step.reason === "not_tracked") {
    return t.merchant360.setup.notTrackedReason;
  }
  return unavailableReasonLabel(step.reason, t.states.unavailable);
}

/**
 * The merchant's setup checklist as "n of m". `m` counts only the steps the platform can tell
 * (`done` or `not_done`); every `unknown` step is left out of it and listed as "not tracked" with
 * its reason, so a step that could not be read is never counted as "not done". When nothing can be
 * counted the card says so instead of printing "0 of 0".
 */
export function SetupProgress({
  setup,
  locale,
  t,
}: {
  readonly setup: PlatformSetupProgress;
  readonly locale: Locale;
  readonly t: Dictionary;
}): ReactElement {
  const labels = t.merchant360.setup;
  const tracked = setup.steps.filter((step) => step.state !== "unknown");
  const untracked = setup.steps.filter((step) => step.state === "unknown");

  let summary: string;
  if (setup.siteType === null) summary = labels.layoutUnknown;
  else if (setup.total === 0) summary = labels.noneTracked;
  else {
    summary = labels.progress
      .replace("{done}", formatNumber(locale, setup.done))
      .replace("{total}", formatNumber(locale, setup.total));
  }

  return (
    <Card role="region" aria-label={labels.title}>
      <CardHeader>
        <CardTitle as="h2">{labels.title}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-foreground text-base font-medium">{summary}</p>
        {tracked.length > 0 ? (
          <ul aria-label={labels.stepsLabel} className="divide-border/50 divide-y">
            {tracked.map((step) => (
              <li key={step.id} className="flex items-center justify-between gap-3 py-2">
                <span>{labels.step[step.id]}</span>
                <Badge variant={step.state === "done" ? "success" : "outline"}>
                  {step.state === "done" ? labels.done : labels.notDone}
                </Badge>
              </li>
            ))}
          </ul>
        ) : null}
        {untracked.length > 0 ? (
          <div className="space-y-2">
            <h3 className="text-muted-foreground text-sm font-medium">{labels.notTrackedTitle}</h3>
            <ul aria-label={labels.notTrackedTitle} className="space-y-1">
              {untracked.map((step) => (
                <li key={step.id} className="text-muted-foreground text-sm">
                  <span className="text-foreground">{labels.step[step.id]}</span>
                  {" — "}
                  {notTrackedReason(step, t)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
