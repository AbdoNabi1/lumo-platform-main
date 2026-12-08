import type { ReactElement, ReactNode } from "react";
import { Unavailable, type UnavailableLabels } from "@/components/states/unavailable";
import type { Fact } from "@/lib/api/platform";

/**
 * One fact as exactly one of: its value (through `render`), its "ok but empty" text (`empty`, for a
 * `null` or an empty list), or the `Unavailable` label with the reason. There is no default and no
 * zero: a fact that is not available can never be mistaken for a figure.
 */
export function FactValue<T>({
  fact,
  labels,
  render,
  empty,
}: {
  readonly fact: Fact<T | null>;
  readonly labels: UnavailableLabels;
  /** Called only for a real value: never for `null` or an empty list. */
  readonly render: (value: T) => ReactNode;
  /** Shown for `ok` with `null` or `[]`; the shared "Unknown" label when absent. */
  readonly empty?: string;
}): ReactElement {
  if (fact.status === "unavailable") {
    return <Unavailable reason={fact.reason} labels={labels} />;
  }
  const { value } = fact;
  if (value === null || (Array.isArray(value) && value.length === 0)) {
    return <span className="text-muted-foreground">{empty ?? labels.unknown}</span>;
  }
  return <>{render(value)}</>;
}
