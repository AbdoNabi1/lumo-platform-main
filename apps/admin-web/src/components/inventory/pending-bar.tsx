"use client";

import { Button } from "@platform/ui";
import { useStockDrafts } from "./stock-draft-context";
import type { Locale } from "@/lib/i18n";
import { formatNumber } from "@/lib/format";

/** The localized "N unsaved changes" for the language's own plural category (Arabic has six). */
function unsavedLabel(
  unsaved: Readonly<Record<"zero" | "one" | "two" | "few" | "many" | "other", string>>,
  count: number,
  locale: Locale,
): string {
  const category = new Intl.PluralRules(locale).select(count);
  return (unsaved[category] ?? unsaved.other).replace("{count}", formatNumber(locale, count));
}

/**
 * The pending-then-Save bar (Shopify's model): "N unsaved changes — Discard / Save". The bar and its
 * `role="status"` line stay MOUNTED even at zero, so a screen reader hears "Saved" after the last change
 * is written and focus restoration after a dialog never lands on a node that just disappeared. Every error
 * of a change that stayed behind is listed with the change it belongs to, whichever page the cell is on.
 */
export function PendingBar({ locale }: { readonly locale: Locale }) {
  const drafts = useStockDrafts();
  const { state, copy } = drafts;
  const count = state.entries.size;
  const failed = [...state.entries.values()].filter((entry) => entry.error !== null);

  let status = "";
  if (state.saving) status = copy.bar.saving;
  else if (count > 0) {
    status = unsavedLabel(copy.bar.unsaved, count, locale);
    if (state.savedNotice !== null) {
      status += ` · ${copy.bar.savedCount.replace("{count}", formatNumber(locale, state.savedNotice.count))}`;
    }
  } else if (state.savedNotice !== null) status = copy.bar.saved;

  return (
    <div data-pending-bar="true" aria-label={copy.bar.label} className="sticky top-16 z-20">
      <div
        className={
          count > 0
            ? "bg-background/95 border-border flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-2 shadow-sm backdrop-blur"
            : undefined
        }
      >
        <p role="status" aria-live="polite" className={status === "" ? "sr-only" : "text-sm"}>
          {status}
        </p>
        {count > 0 && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={drafts.requestDiscard}
              disabled={state.saving || drafts.discardableCount === 0}
            >
              {copy.bar.discard}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => void drafts.save()}
              loading={state.saving}
              disabled={state.saving}
            >
              {state.saving ? copy.bar.saving : copy.bar.save}
            </Button>
          </div>
        )}
      </div>
      {state.entries.size > 100 ||
      [...state.entries.values()].some((entry) => entry.attempt === "notAttempted") ? (
        <p className="text-muted-foreground mt-2 text-xs">{copy.bar.batchLimit}</p>
      ) : null}
      {failed.length > 0 && (
        <ul className="text-destructive mt-2 flex flex-col gap-1 text-xs">
          {failed.map((entry) => (
            <li key={entry.opKey}>
              <bdi dir="auto">{entry.label}</bdi>: {entry.error}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
