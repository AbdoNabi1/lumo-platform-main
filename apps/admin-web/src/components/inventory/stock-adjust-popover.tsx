"use client";

import { useId, useState, type ReactNode } from "react";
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
  NativeSelect,
  Textarea,
  cn,
} from "@platform/ui";
import {
  normalizeDigits,
  parseStockDelta,
  parseWholeQuantity,
  SIGNED_QUANTITY_PATTERN,
  WHOLE_QUANTITY_PATTERN,
} from "@/lib/digits";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import {
  DEFAULT_STOCK_REASON,
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  type StockAdjustmentReason,
} from "@/lib/inventory/stock-adjustment-reasons";
import type { StockDraftMode } from "@/lib/inventory/stock-batch";
import { draftKey, isFrozen } from "@/lib/inventory/stock-draft-reducer";
import { useStockDrafts } from "./stock-draft-context";

/** What a change is about, and the server's numbers it is measured against (never mutated). */
export interface StockCellTarget {
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
  readonly productTitle: string;
  readonly variantTitle: string | null;
  readonly locationName: string;
  readonly current: { readonly onHand: number; readonly reserved: number };
}

type Tab = "setTo" | "adjustBy";

/**
 * Shopify's cell popover: Set to | Adjust by, a reason (default Correction) and an optional note. It only
 * STAGES a change — nothing is written until Save on the pending bar. Input is normalized (Arabic-Indic and
 * Eastern digits become ASCII as they are typed or pasted) and checked here first, with the same rules the
 * server enforces: whole numbers, within the bound, and never below Committed.
 */
export function StockAdjustPopover({
  target,
  column,
  locale,
  trigger,
}: {
  readonly target: StockCellTarget;
  readonly column: "available" | "onHand";
  readonly locale: Locale;
  readonly trigger: ReactNode;
}) {
  const drafts = useStockDrafts();
  const copy = drafts.copy;
  const key = draftKey(target);
  const existing = drafts.state.entries.get(key);
  const locked = existing !== undefined && isFrozen(existing);
  const ids = useId();

  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("setTo");
  const [raw, setRaw] = useState("");
  const [reason, setReason] = useState<StockAdjustmentReason>(DEFAULT_STOCK_REASON);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleOpenChange = (next: boolean) => {
    if (next) {
      if (locked) return;
      // Re-opening a pending change starts from it, in the form it was entered.
      if (existing !== undefined) {
        // A pending Set to for the OTHER column is not this column's number: keep only reason and note.
        const sameKind = existing.mode === "delta" || existing.mode === column;
        setTab(existing.mode === "delta" ? "adjustBy" : "setTo");
        setRaw(
          !sameKind
            ? ""
            : existing.mode === "delta" && existing.value > 0
              ? `+${existing.value}`
              : String(existing.value),
        );
        setReason(existing.reason);
        setNote(existing.note);
      } else {
        setTab("setTo");
        setRaw("");
        setReason(DEFAULT_STOCK_REASON);
        setNote("");
      }
      setError(null);
    }
    setOpen(next);
  };

  const stage = () => {
    const errors = copy.errors;
    if (note.length > STOCK_NOTE_MAX_LENGTH) {
      setError(errors.noteTooLong);
      return;
    }
    const { onHand, reserved } = target.current;
    let mode: StockDraftMode;
    let value: number;
    if (tab === "setTo") {
      const parsed = parseWholeQuantity(raw);
      if (parsed === "invalid") {
        setError(errors.invalidWhole);
        return;
      }
      if (parsed > STOCK_QUANTITY_MAX) {
        setError(errors.tooLarge);
        return;
      }
      mode = column === "onHand" ? "onHand" : "available";
      value = parsed;
      if (mode === "onHand" && value < reserved) {
        setError(errors.belowCommitted.replace("{reserved}", formatNumber(locale, reserved)));
        return;
      }
    } else {
      const parsed = parseStockDelta(raw);
      if (parsed === "invalid") {
        setError(errors.invalidDelta);
        return;
      }
      if (Math.abs(parsed) > STOCK_QUANTITY_MAX) {
        setError(errors.tooLarge);
        return;
      }
      mode = "delta";
      value = parsed;
      const resulting = onHand + value;
      if (resulting < 0) {
        setError(errors.belowZero);
        return;
      }
      if (resulting < reserved) {
        setError(errors.belowCommitted.replace("{reserved}", formatNumber(locale, reserved)));
        return;
      }
    }

    // Typing the number that is already there changes nothing: drop any pending change for the cell.
    const unchanged =
      (mode === "available" && value === onHand - reserved) ||
      (mode === "onHand" && value === onHand) ||
      (mode === "delta" && value === 0);
    if (unchanged) {
      if (existing !== undefined) drafts.remove(key);
      setOpen(false);
      return;
    }

    drafts.upsert({
      productId: target.productId,
      variantId: target.variantId,
      warehouseId: target.warehouseId,
      mode,
      value,
      reason,
      note,
      label: `${target.productTitle}${target.variantTitle === null ? "" : ` · ${target.variantTitle}`} · ${target.locationName}`,
    });
    setOpen(false);
  };

  const quantityId = `${ids}-quantity`;
  const reasonId = `${ids}-reason`;
  const noteId = `${ids}-note`;
  const columnLabel = column === "available" ? copy.editAvailable : copy.editOnHand;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{copy.popoverTitle}</DialogTitle>
          <DialogDescription>
            {columnLabel} — <bdi dir="auto">{target.productTitle}</bdi>
            {target.variantTitle !== null && (
              <>
                {" / "}
                <bdi dir="auto">{target.variantTitle}</bdi>
              </>
            )}
            {" · "}
            <bdi dir="auto">{target.locationName}</bdi>
          </DialogDescription>
        </DialogHeader>

        <form
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            stage();
          }}
        >
          <div role="tablist" className="bg-muted flex gap-1 rounded-xl p-1">
            {(["setTo", "adjustBy"] as const).map((candidate) => (
              <button
                key={candidate}
                type="button"
                role="tab"
                aria-selected={tab === candidate}
                onClick={() => {
                  setTab(candidate);
                  setRaw("");
                  setError(null);
                }}
                className={cn(
                  "flex-1 rounded-lg px-3 py-1.5 text-sm font-medium",
                  tab === candidate ? "bg-card shadow-sm" : "text-muted-foreground",
                )}
              >
                {candidate === "setTo" ? copy.setTo : copy.adjustBy}
              </button>
            ))}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={quantityId}>
              {tab === "setTo" ? copy.setToLabel : copy.adjustByLabel}
            </Label>
            <Input
              id={quantityId}
              name="quantity"
              type="text"
              inputMode={tab === "setTo" ? "numeric" : "text"}
              pattern={tab === "setTo" ? WHOLE_QUANTITY_PATTERN : SIGNED_QUANTITY_PATTERN}
              dir="ltr"
              autoComplete="off"
              value={raw}
              onChange={(event) => {
                setRaw(normalizeDigits(event.target.value));
                setError(null);
              }}
              aria-invalid={error !== null || undefined}
              aria-describedby={error !== null ? `${ids}-error` : undefined}
            />
            {tab === "adjustBy" && (
              <p className="text-muted-foreground text-xs">{copy.adjustByHint}</p>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={reasonId}>{copy.reasonLabel}</Label>
            <NativeSelect
              id={reasonId}
              value={reason}
              onChange={(event) => setReason(event.target.value as StockAdjustmentReason)}
            >
              {STOCK_ADJUSTMENT_REASONS.map((candidate) => (
                <option key={candidate} value={candidate}>
                  {copy.reasons[candidate]}
                </option>
              ))}
            </NativeSelect>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor={noteId}>{copy.noteLabel}</Label>
            <Textarea
              id={noteId}
              rows={2}
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
                setError(null);
              }}
            />
          </div>

          {error !== null && (
            <p id={`${ids}-error`} role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}

          <DialogFooter>
            {existing !== undefined && (
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  drafts.remove(key);
                  setOpen(false);
                }}
              >
                {copy.removeChange}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {copy.cancel}
            </Button>
            <Button type="submit">{copy.stage}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
