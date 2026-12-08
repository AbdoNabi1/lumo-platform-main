import type { ReactElement } from "react";
import type { Dictionary } from "@/messages/en";

export type UnavailableLabels = Dictionary["states"]["unavailable"];

/** The text for a fact's `unavailable` reason; an unrecognised reason reads as "unknown". */
export function unavailableReasonLabel(reason: string, labels: UnavailableLabels): string {
  if (reason === "read_failed") return labels.readFailed;
  if (reason === "not_configured") return labels.notConfigured;
  return labels.unknown;
}

/**
 * The ONLY way a fact that is not available is rendered: the "Not available" label plus the reason.
 * Never "0", never blank, never an estimate: a reader must not mistake a missing figure for a zero.
 */
export function Unavailable({
  reason,
  labels,
}: {
  readonly reason: string;
  readonly labels: UnavailableLabels;
}): ReactElement {
  const reasonLabel = unavailableReasonLabel(reason, labels);
  return (
    <span className="text-muted-foreground" title={reasonLabel}>
      {labels.label}
      <span className="sr-only"> — {reasonLabel}</span>
    </span>
  );
}
