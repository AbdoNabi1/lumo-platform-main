"use client";

import { useRef, useState, useTransition } from "react";
import { XIcon } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/ui";
import { prepareBulkProductStatusAction, runBulkProductStatusAction } from "@/app/products/actions";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import {
  MAX_BULK_PRODUCTS,
  type BulkAttempt,
  type BulkProductOutcome,
  type BulkProductResult,
  type BulkProductTarget,
  type ProductBulkPermissions,
} from "@/lib/products/bulk-status";
import type { Dictionary } from "@/messages/en";
import { useProductsSelection } from "./products-selection";

/** What the last bulk run left behind: a whole-run error, or the per-product results. */
type Note =
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "results"; readonly results: readonly BulkProductOutcome[] };

/** The localized plural form for the language's own categories (Arabic has six). */
function pluralForm(
  forms: Readonly<Record<"zero" | "one" | "two" | "few" | "many" | "other", string>>,
  count: number,
  locale: Locale,
): string {
  const category = new Intl.PluralRules(locale).select(count);
  return (forms[category] ?? forms.other).replace("{count}", formatNumber(locale, count));
}

/**
 * The bulk bar of the Products list: "N selected — Set as active / Set as draft / Archive / Clear selection".
 * Offered only for what the role may do (the server action re-checks, the API is final). Archive asks first,
 * in the real Dialog: it opens on Cancel, Escape and Cancel keep the selection, and focus goes back to the
 * Archive button afterwards. The bar stays mounted after a run (empty selection included) so focus always has
 * somewhere to land and the per-product results stay readable; only `saved` and `noop` products leave the
 * selection, so failed ones remain selected and listed after the refresh.
 */
export function ProductsBulkBar({
  products,
  permissions,
  t,
  locale,
}: {
  /** The products on this page, to name results. */
  readonly products: readonly { readonly id: string; readonly name: string }[];
  readonly permissions: ProductBulkPermissions;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const copy = t.productsList.bulk;
  const { ids, notice, remove, clear } = useProductsSelection();
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState<Note | null>(null);
  const [frozen, setFrozen] = useState<{
    target: BulkProductTarget;
    attempts: readonly BulkAttempt[];
  } | null>(null);
  /**
   * Which request opened the archive dialog (and how many products it names); a completion closes the
   * dialog only if it still owns it, so a late result can never close a dialog opened afterwards.
   */
  const [archiveOp, setArchiveOp] = useState<{
    readonly op: number;
    readonly count: number;
  } | null>(null);
  const opSequence = useRef(0);
  /** Keys whose request may have reached the API without a definitive answer (a lost or unclear reply). */
  const inDoubt = useRef(new Set<string>());
  const archiveRef = useRef<HTMLButtonElement>(null);
  const clearRef = useRef<HTMLButtonElement>(null);
  const dismissRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const names = new Map(products.map((product) => [product.id, product.name]));

  function run(target: BulkProductTarget, done?: () => void): void {
    const selected = [...ids];
    if (frozen !== null && frozen.target !== target) return;
    startTransition(async () => {
      let result: BulkProductResult;
      let preparedResults: readonly BulkProductOutcome[] = [];
      let sentAttempts: readonly BulkAttempt[] = [];
      try {
        let operation = frozen;
        if (operation === null) {
          const preparation = await prepareBulkProductStatusAction({ target, ids: selected });
          if (preparation.status !== "ok") {
            setNote({ kind: "error", message: preparation.message });
            done?.();
            return;
          }
          preparedResults = preparation.results;
          operation = { target, attempts: preparation.attempts };
          if (operation.attempts.length > 0) setFrozen(operation);
        }
        sentAttempts = operation.attempts;
        result =
          operation.attempts.length === 0
            ? { status: "ok", results: [] }
            : await runBulkProductStatusAction({
                target,
                ids: operation.attempts.map((attempt) => attempt.id),
                attempts: operation.attempts,
              });
        if (result.status === "ok") {
          const answered = new Map(result.results.map((entry) => [entry.id, entry]));
          // An attempt stays frozen until something resolves THAT attempt: a validated success, an
          // unchanged product, or a refusal of its own execution. A refusal that may have been decided
          // before the idempotency lookup (401/403/422) only resolves an attempt that was never sent
          // before; for one already in doubt it proves nothing, so the same key and request stay.
          const unresolved = operation.attempts.filter((attempt) => {
            const entry = answered.get(attempt.id);
            if (entry === undefined || entry.outcome === "unknown") return true;
            return (
              entry.outcome === "refused" &&
              inDoubt.current.has(attempt.key) &&
              entry.provesNoEffect !== true
            );
          });
          for (const attempt of unresolved) inDoubt.current.add(attempt.key);
          setFrozen(unresolved.length === 0 ? null : { target, attempts: unresolved });
          result = {
            status: "ok",
            results: [
              ...preparedResults,
              ...result.results.map((entry) =>
                entry.outcome === "refused" && unresolved.some((attempt) => attempt.id === entry.id)
                  ? { ...entry, message: copy.reasons.unknown }
                  : entry,
              ),
            ],
          };
        } else if (frozen === null) {
          setFrozen(null);
        }
      } catch {
        // The request may have reached the API: every attempt it carried is now in doubt.
        for (const attempt of sentAttempts) inDoubt.current.add(attempt.key);
        result = { status: "invalid", message: copy.server.unexpected };
      }
      if (result.status === "ok") {
        remove(
          result.results
            .filter((entry) => entry.outcome === "saved" || entry.outcome === "noop")
            .map((entry) => entry.id),
        );
        setNote({ kind: "results", results: result.results });
      } else {
        setNote({ kind: "error", message: result.message });
      }
      done?.();
    });
  }

  function openArchive(): void {
    opSequence.current += 1;
    setArchiveOp({ op: opSequence.current, count: ids.length });
  }

  function confirmArchive(): void {
    const owner = archiveOp?.op;
    run("archived", () => setArchiveOp((current) => (current?.op === owner ? null : current)));
  }

  const canAct = (ids.length > 0 || frozen !== null) && !pending;
  const showBar = ids.length > 0 || note !== null || frozen !== null;

  const summary = (results: readonly BulkProductOutcome[]): string => {
    const count = (match: (entry: BulkProductOutcome) => boolean) => results.filter(match).length;
    const updated = count((entry) => entry.outcome === "saved");
    const unchanged = count((entry) => entry.outcome === "noop");
    const failed = count((entry) => entry.outcome === "refused" || entry.outcome === "unknown");
    return [
      copy.summary.updated.replace("{count}", formatNumber(locale, updated)),
      ...(unchanged > 0
        ? [copy.summary.unchanged.replace("{count}", formatNumber(locale, unchanged))]
        : []),
      ...(failed > 0 ? [copy.summary.failed.replace("{count}", formatNumber(locale, failed))] : []),
    ].join(" · ");
  };

  return (
    <>
      {showBar && (
        <div
          role="toolbar"
          aria-label={copy.toolbarLabel}
          className="border-border bg-card sticky top-2 z-20 flex flex-col gap-2 border-b px-4 py-2 sm:px-5"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-foreground me-2 text-sm font-semibold">
              {copy.selectedCount.replace("{count}", formatNumber(locale, ids.length))}
            </span>
            {permissions.canPublish && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canAct || (frozen !== null && frozen.target !== "active")}
                  onClick={() => run("active")}
                >
                  {copy.setActive}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!canAct || (frozen !== null && frozen.target !== "draft")}
                  onClick={() => run("draft")}
                >
                  {copy.setDraft}
                </Button>
              </>
            )}
            {permissions.canArchive && (
              <Button
                ref={archiveRef}
                type="button"
                size="sm"
                variant="outline"
                disabled={!canAct || (frozen !== null && frozen.target !== "archived")}
                onClick={openArchive}
              >
                {copy.archive}
              </Button>
            )}
            <Button
              ref={clearRef}
              type="button"
              size="sm"
              variant="ghost"
              disabled={ids.length === 0 || pending || frozen !== null}
              onClick={clear}
            >
              {copy.clear}
            </Button>
            {pending && <span className="text-muted-foreground text-sm">{copy.working}</span>}
          </div>

          {notice === "tooMany" && (
            <p role="alert" className="text-destructive text-sm">
              {t.productsList.selection.tooMany.replace(
                "{max}",
                formatNumber(locale, MAX_BULK_PRODUCTS),
              )}
            </p>
          )}

          {note?.kind === "error" && (
            <div className="flex items-start gap-3">
              <p role="alert" className="text-destructive min-w-0 flex-1 text-sm">
                {note.message}
              </p>
              <Button
                ref={dismissRef}
                type="button"
                variant="ghost"
                size="sm"
                aria-label={copy.dismiss}
                onClick={() => setNote(null)}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          )}

          {note?.kind === "results" && (
            <div className="flex items-start gap-3">
              <div role="status" className="min-w-0 flex-1 text-sm">
                <p className="font-medium">{summary(note.results)}</p>
                {note.results.some(
                  (entry) => entry.outcome === "refused" || entry.outcome === "unknown",
                ) && (
                  <details className="mt-1" open>
                    <summary className="text-muted-foreground cursor-pointer">
                      {copy.details}
                    </summary>
                    <ul className="mt-1 list-disc ps-5">
                      {note.results.flatMap((entry) =>
                        entry.outcome === "refused" || entry.outcome === "unknown"
                          ? [
                              <li key={entry.id}>
                                <bdi dir="auto">{names.get(entry.id) ?? entry.id}</bdi>
                                {" — "}
                                {entry.message}
                              </li>,
                            ]
                          : [],
                      )}
                    </ul>
                  </details>
                )}
              </div>
              <Button
                ref={dismissRef}
                type="button"
                variant="ghost"
                size="sm"
                aria-label={copy.dismiss}
                onClick={() => setNote(null)}
              >
                <XIcon aria-hidden="true" />
              </Button>
            </div>
          )}
        </div>
      )}

      <Dialog
        open={archiveOp !== null}
        onOpenChange={(next) => {
          // A run in flight cannot be dismissed away: its completion decides when the dialog closes.
          if (!next && !pending) setArchiveOp(null);
        }}
      >
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancelRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const trigger = archiveRef.current;
            const target =
              trigger !== null && !trigger.disabled
                ? trigger
                : (dismissRef.current ?? clearRef.current);
            target?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {pluralForm(copy.archiveDialog.title, archiveOp?.count ?? ids.length, locale)}
            </DialogTitle>
            <DialogDescription>{copy.archiveDialog.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              ref={cancelRef}
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setArchiveOp(null)}
            >
              {copy.archiveDialog.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={pending}
              disabled={pending}
              onClick={confirmArchive}
            >
              {copy.archiveDialog.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
