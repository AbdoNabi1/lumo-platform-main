"use client";

import type { AcceptSummaryLine } from "@/lib/returns/accept-summary";
import {
  RETURN_DISPOSITIONS,
  type ReturnDispositionValue,
  type ReturnV2Dto,
} from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import { Label } from "@platform/ui";
import { manualRestockOf, rowsOf, type DraftLine, type RestockBlock } from "./accept-rules";
import { LineLabel, type LineName } from "./line-label";
import { sentence } from "./sentence";

export function dispositionText(value: ReturnDispositionValue, t: Dictionary): string {
  const copy = t.returnAccept;
  return {
    restock: copy.restock,
    discard: copy.discard,
    refurbish: copy.refurbish,
    return_to_vendor: copy.returnToVendor,
  }[value];
}

/** What the preview says this choice would do: an estimate, never what happened. */
export function estimateText(line: AcceptSummaryLine, t: Dictionary): string | null {
  const copy = t.returnAccept;
  const fill = (template: string) =>
    template
      .replace("{applied}", String(line.applied))
      .replace("{requested}", String(line.requested))
      .replace("{shortfall}", String(line.shortfall));
  if (line.state === "no_stock") return copy.estimateNoStock;
  if (line.state === "exhausted") return fill(copy.estimateNoneLeft);
  if (line.state === "absent") return copy.estimateNoRecord;
  if (line.state !== "restock") return null;
  return fill(line.shortfall === 0 ? copy.estimate : copy.estimateShort);
}

/** Units staff already put back by hand: said before a restock can count them twice. */
export function manualText(returnRequest: ReturnV2Dto, ref: string, t: Dictionary): string | null {
  const manual = manualRestockOf(returnRequest, ref);
  if (manual === undefined) return null;
  if (manual.state === "unavailable") return t.returnAccept.manualUnknown;
  return manual.quantity > 0
    ? t.returnAccept.manualAdded.replace("{count}", String(manual.quantity))
    : null;
}

const selectClass =
  "border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 rounded-xl border px-3.5 text-sm transition-colors ease-out";

export const fieldId = (base: string, ref: string, name: "disposition" | "location") =>
  `${base}-${ref}-${name}`;

/** One returned line's choice: what happens to it, from which row, and what that would do. */
export function AcceptLine({
  base,
  returnRequest,
  lineRef,
  quantity,
  name,
  chosen,
  block,
  summary,
  error,
  disabled,
  onChange,
  t,
}: {
  readonly base: string;
  readonly returnRequest: ReturnV2Dto;
  readonly lineRef: string;
  readonly quantity: number;
  readonly name: LineName;
  readonly chosen: DraftLine | undefined;
  readonly block: RestockBlock | null;
  readonly summary: AcceptSummaryLine;
  readonly error: "choice" | "location" | undefined;
  readonly disabled: boolean;
  readonly onChange: (next: DraftLine) => void;
  readonly t: Dictionary;
}) {
  const copy = t.returnAccept;
  const rows = rowsOf(returnRequest, lineRef);
  const disposition = chosen?.disposition ?? "";
  const restock = disposition === "restock";
  const placeName = (warehouseName: string | null) => warehouseName ?? copy.unnamedLocation;
  const blocked = {
    capacity: copy.blockedCapacity,
    failed: copy.blockedFailed,
    // recorded the old way is recorded, only not in the way a restock needs
    receipt: returnRequest.receipt === null ? copy.blockedReceipt : copy.receiptAgain,
    unavailable: copy.blockedUnavailable,
    pending: copy.blockedPending,
    review: copy.blockedReview,
  };
  const errorId = `${base}-${lineRef}-error`;
  const errorFor = (field: "choice" | "location") =>
    error === field
      ? { "aria-invalid": true as const, "aria-describedby": errorId }
      : { "aria-invalid": undefined, "aria-describedby": undefined };
  const estimate = estimateText(summary, t);
  const manual = restock ? manualText(returnRequest, lineRef, t) : null;
  const dispositionId = fieldId(base, lineRef, "disposition");
  const locationId = fieldId(base, lineRef, "location");

  return (
    <fieldset
      disabled={disabled}
      className="border-border flex flex-col gap-2 rounded-xl border p-3"
    >
      <legend className="px-1 font-medium">
        <LineLabel line={name} /> <span className="tabular-nums">× {quantity}</span>
      </legend>
      <div className="flex flex-col gap-1">
        <Label htmlFor={dispositionId} className="text-xs">
          {copy.dispositionLabel}
        </Label>
        <select
          id={dispositionId}
          className={selectClass}
          value={disposition}
          {...errorFor("choice")}
          // an only row is pinned by `settleDraft` as soon as it is on screen
          onChange={(event) => {
            const next = event.target.value as ReturnDispositionValue | "";
            onChange({ disposition: next, itemId: null });
          }}
        >
          <option value="">{copy.choose}</option>
          {RETURN_DISPOSITIONS.filter((value) => value !== "restock" || block === null).map(
            (value) => (
              <option key={value} value={value}>
                {dispositionText(value, t)}
              </option>
            ),
          )}
        </select>
      </div>
      {block !== null && <p className="text-muted-foreground text-xs">{blocked[block]}</p>}
      {chosen?.gone && (
        <p role="status" className="text-destructive text-xs">
          {copy.locationGone}
        </p>
      )}
      {restock && rows.length > 1 && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={locationId} className="text-xs">
            {copy.locationLabel}
          </Label>
          <select
            id={locationId}
            className={selectClass}
            value={chosen?.itemId ?? ""}
            {...errorFor("location")}
            onChange={(event) =>
              onChange({ disposition: "restock", itemId: event.target.value || null })
            }
          >
            <option value="">{copy.chooseLocation}</option>
            {rows.map((row) => (
              <option key={row.itemId} value={row.itemId} dir="auto">
                {copy.locationOption
                  .replace("{name}", placeName(row.warehouseName))
                  .replace("{count}", String(row.remaining))}
              </option>
            ))}
          </select>
        </div>
      )}
      {restock && rows.length === 1 && (
        <p className="text-muted-foreground text-xs">
          {sentence(copy.locationOnly, {
            name: <bdi dir="auto">{placeName(rows[0]!.warehouseName)}</bdi>,
            count: String(rows[0]!.remaining),
          })}
        </p>
      )}
      {estimate !== null && <p className="text-xs">{estimate}</p>}
      {manual !== null && <p className="text-muted-foreground text-xs">{manual}</p>}
      {error !== undefined && (
        <p id={errorId} className="text-destructive text-xs">
          {error === "choice" ? copy.errorChoice : copy.errorLocation}
        </p>
      )}
    </fieldset>
  );
}
