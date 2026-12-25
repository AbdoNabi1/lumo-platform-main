"use client";

import Link from "next/link";
import { Button, Card, CardContent, CardHeader, CardTitle, Input } from "@platform/ui";
import { WHOLE_QUANTITY_PATTERN } from "@/lib/digits";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type {
  RefundContextLine,
  RefundLineSource,
  RestockPlace,
} from "@/lib/orders/refund-context";
import {
  draftKey,
  shelfKey,
  type RefundDraft,
  type RefundFieldError,
} from "@/lib/orders/refund-draft";
import { CheckboxRow } from "@/components/products/editor/field";
import type { Dictionary } from "@/messages/en";
import { LineLabel, lineText } from "../returns/line-label";
import { fill, Problem } from "./refund-field";

const selectClass =
  "border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 rounded-xl border px-3.5 text-sm transition-colors ease-out";

/** The box "Restock items", and the place of a line that left several (wave 3b-2b-2). */
export interface RestockFields {
  readonly offered: boolean;
  readonly on: boolean;
  /** Order lines whose place staff have to choose. */
  readonly choose: readonly string[];
  readonly shelves: RefundDraft["shelves"];
  readonly onToggle: (on: boolean) => void;
  readonly onShelf: (orderItemId: string, itemId: string) => void;
}

const waiting = { unfulfilled: "inOpenFulfilment", fulfilled: "onReturn" } as const;

/** One of Shopify's two groups: its lines, how many units of each can be chosen, and why not more. */
export function RefundGroup({
  group,
  lines,
  quantities,
  errors,
  fieldId,
  onType,
  restock,
  orderId,
  currency,
  locale,
  t,
}: {
  readonly group: RefundLineSource;
  readonly lines: readonly RefundContextLine[];
  readonly quantities: RefundDraft["quantities"];
  readonly errors: Readonly<Record<string, RefundFieldError>>;
  /** The element id of a field, by its draft key. */
  readonly fieldId: (key: string) => string;
  readonly onType: (key: string, typed: string) => void;
  readonly restock: RestockFields;
  readonly orderId: string;
  readonly currency: string;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const k = t.refundPage;
  const shown = lines.filter((line) => line.exact && (line[group] > 0 || line[waiting[group]] > 0));
  if (shown.length === 0) return null;
  const title = k[group];
  const why = { pending: k.restockPending, untracked: k.restockUntracked, review: k.restockReview };
  const places = t.returnAccept;
  return (
    <Card role="group" aria-labelledby={fieldId(`${group}-title`)}>
      <CardHeader>
        <CardTitle as="h2" id={fieldId(`${group}-title`)}>
          {title}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ul className="divide-border flex flex-col divide-y">
          {shown.map((line) => {
            const key = draftKey(line.orderItemId, group);
            const id = fieldId(key);
            const error = errors[key];
            const max = String(line[group]);
            const held = line[waiting[group]];
            return (
              <li key={key} className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-medium">
                      <LineLabel line={line} />
                    </p>
                    <p className="text-muted-foreground text-xs">
                      {fill(k.unitPrice, {
                        price: formatCurrency(locale, line.unitPriceMinor, currency),
                      })}
                    </p>
                  </div>
                  {line[group] > 0 && (
                    <div className="flex shrink-0 items-center gap-2">
                      <Input
                        id={id}
                        inputMode="numeric"
                        pattern={WHOLE_QUANTITY_PATTERN}
                        className="w-20"
                        placeholder="0"
                        value={quantities[key] ?? ""}
                        aria-label={fill(k.quantityOf, { item: `${lineText(line)} (${title})` })}
                        aria-invalid={error !== undefined || undefined}
                        aria-describedby={
                          error === undefined ? `${id}-max` : `${id}-max ${id}-error`
                        }
                        onChange={(event) => onType(key, event.target.value)}
                      />
                      <span id={`${id}-max`} className="text-muted-foreground text-sm tabular-nums">
                        {fill(k.ofMax, { max })}
                      </span>
                    </div>
                  )}
                </div>
                {error !== undefined && (
                  <Problem id={`${id}-error`}>
                    {error === "invalid" ? k.errorQuantity : fill(k.errorQuantityMax, { max })}
                  </Problem>
                )}
                {group === "fulfilled" &&
                  line[group] > 0 &&
                  line.restock !== undefined &&
                  line.restock.state in why && (
                    <p className="text-muted-foreground text-xs">
                      {why[line.restock.state as keyof typeof why]}
                    </p>
                  )}
                {group === "fulfilled" &&
                  restock.on &&
                  restock.choose.includes(line.orderItemId) && (
                    <PlaceField
                      id={fieldId(shelfKey(line.orderItemId))}
                      label={fill(k.restockPlaceOf, { item: lineText(line) })}
                      value={restock.shelves[line.orderItemId] ?? ""}
                      invalid={errors[shelfKey(line.orderItemId)] !== undefined}
                      places={line.restock?.candidates ?? []}
                      copy={places}
                      onChange={(itemId) => restock.onShelf(line.orderItemId, itemId)}
                    />
                  )}
                {held > 0 && (
                  <p className="text-muted-foreground text-xs">
                    {fill(group === "unfulfilled" ? k.inOpenFulfilment : k.onReturn, {
                      count: String(held),
                    })}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
        {group === "fulfilled" && restock.offered && (
          <div className="flex flex-col gap-1">
            <CheckboxRow
              label={k.restock}
              checked={restock.on}
              aria-describedby={fieldId("restock-hint")}
              onChange={(event) => restock.onToggle(event.target.checked)}
            />
            <p id={fieldId("restock-hint")} className="text-muted-foreground text-xs">
              {k.restockHint}
            </p>
          </div>
        )}
        <p className="text-muted-foreground text-xs">
          {group === "unfulfilled"
            ? k.unfulfilledHint
            : shown.some((line) => line.fulfilled > 0 && line.restock === undefined)
              ? k.fulfilledHint
              : k.fulfilledHintRestock}
        </p>
        {group === "fulfilled" && (
          <Button asChild variant="outline" size="sm" className="self-start">
            <Link href={`/orders/${orderId}/returns`}>{k.createReturn}</Link>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function PlaceField({
  id,
  label,
  value,
  invalid,
  places,
  copy,
  onChange,
}: {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly invalid: boolean;
  readonly places: readonly RestockPlace[];
  readonly copy: Dictionary["returnAccept"];
  readonly onChange: (itemId: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <select
        id={id}
        className={selectClass}
        aria-label={label}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-error` : undefined}
        // one that is no longer offered reads as not chosen
        value={places.some((place) => place.itemId === value) ? value : ""}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{copy.chooseLocation}</option>
        {places.map((place) => (
          <option key={place.itemId} value={place.itemId} dir="auto">
            {fill(copy.locationOption, {
              name: place.warehouseName ?? copy.unnamedLocation,
              count: String(place.remaining),
            })}
          </option>
        ))}
      </select>
      {invalid && <Problem id={`${id}-error`}>{copy.errorLocation}</Problem>}
    </div>
  );
}

/** Lines whose own records disagree: named, so nobody wonders where they went, but never offered by quantity. */
export function RefundReviewLines({
  lines,
  t,
}: {
  readonly lines: readonly RefundContextLine[];
  readonly t: Dictionary;
}) {
  const shown = lines.filter((line) => !line.exact);
  if (shown.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t.refundPage.review}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="flex flex-col gap-1 text-sm">
          {shown.map((line) => (
            <li key={line.orderItemId} className="break-words">
              <LineLabel line={line} />
            </li>
          ))}
        </ul>
        <p className="text-muted-foreground text-xs">{t.refundPage.reviewHint}</p>
      </CardContent>
    </Card>
  );
}
