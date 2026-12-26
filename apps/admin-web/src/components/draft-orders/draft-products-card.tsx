"use client";

import { useEffect, useId, useRef, useState } from "react";
import { SearchIcon, XIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { ProductThumb } from "@/components/products/product-thumb";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { DraftFormLine } from "@/lib/orders/draft-orders";
import { plainAmount } from "@/lib/products/money";
import type { Dictionary } from "@/messages/en";
import { DraftProductPicker } from "./draft-product-picker";

/** The API's per-line cap (`MAX_DRAFT_LINE_QUANTITY`). */
const MAX_QUANTITY = 9999;

const sameLine = (a: DraftFormLine, b: DraftFormLine) =>
  a.productId === b.productId && a.variantId === b.variantId;

const lineKey = (line: DraftFormLine) => `${line.productId}:${line.variantId ?? ""}`;

/**
 * Shopify's Products card (spec §4.9): a search field and Browse, both opening the picker (the field
 * hands over what was typed), and one row per line with its quantity. Adding a variant that is
 * already a line raises its quantity — the server merges too (Ruling 20). Prices are display only.
 */
export function DraftProductsCard({
  lines,
  onChange,
  onRefused,
  resetKey = 0,
  errors,
  editable,
  currency,
  t,
  locale,
}: {
  readonly lines: readonly DraftFormLine[];
  /**
   * A change to the lines as they are when it is applied. `lines` above is what was rendered: a
   * refresh or a save can have replaced them since, so nothing is built from it.
   */
  readonly onChange: (
    change: (current: readonly DraftFormLine[]) => readonly DraftFormLine[],
  ) => void;
  /** A line's quantity box holds text that cannot be read (or no longer does). */
  readonly onRefused?: (line: string, refused: boolean) => void;
  /** A new value puts every quantity box back to its line's quantity. */
  readonly resetKey?: number;
  readonly errors: Readonly<Record<string, string>>;
  readonly editable: boolean;
  readonly currency: string | null;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const e = t.draftOrders.editor.products;
  const id = useId();
  const [picker, setPicker] = useState<{ readonly query: string } | null>(null);
  /** The lines whose quantity box does not read. */
  const held = useRef(new Set<string>());
  /** A held line the picker was asked to add to: its box gets the focus as the picker goes. */
  const wanted = useRef<string | null>(null);
  const boxId = (key: string) => `${id}-quantity-${key}`;

  const add = (line: DraftFormLine) => {
    // A held line's number may be one only passed on the way ("35" erased holds "3"), so there is
    // nothing to add one to: the line stays as it is. A line that is gone holds nothing.
    const key = lineKey(line);
    if (held.current.has(key)) {
      wanted.current = key;
      return;
    }
    onChange((current) =>
      current.some((l) => sameLine(l, line))
        ? current.map((l) =>
            sameLine(l, line) ? { ...l, quantity: Math.min(MAX_QUANTITY, l.quantity + 1) } : l,
          )
        : [...current, line],
    );
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{e.title}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {editable && (
          <div className="flex gap-2">
            <div className="relative flex-1">
              <Label htmlFor={`${id}-search`} className="sr-only">
                {e.search}
              </Label>
              <SearchIcon
                aria-hidden="true"
                className="text-muted-foreground pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2"
              />
              <Input
                id={`${id}-search`}
                type="search"
                dir="auto"
                value=""
                placeholder={e.search}
                className="ps-9"
                onChange={(event) => setPicker({ query: event.target.value })}
              />
            </div>
            <Button type="button" variant="outline" onClick={() => setPicker({ query: "" })}>
              {e.browse}
            </Button>
          </div>
        )}
        {errors["lines"] !== undefined && (
          <p role="alert" className="text-destructive text-sm">
            {errors["lines"]}
          </p>
        )}
        {lines.length === 0 ? (
          <p className="text-muted-foreground text-sm">{e.empty}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {lines.map((line, index) => {
              const error =
                errors[`lines.${index}`] ??
                errors[`lines.${index}.quantity`] ??
                errors[`lines.${index}.variantId`];
              return (
                <li key={lineKey(line)} className="flex flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-3">
                    <ProductThumb url={line.imageUrl} alt="" className="size-12" />
                    <div className="min-w-0 flex-1">
                      <p dir="auto" className="truncate font-medium">
                        {line.title}
                      </p>
                      <p dir="auto" className="text-muted-foreground text-sm">
                        {[line.variantTitle, line.sku].filter((part) => part !== null).join(" · ")}
                      </p>
                      <p className="text-muted-foreground text-sm tabular-nums">
                        {line.unitPriceMinor !== null && currency !== null
                          ? e.each.replace("{price}", () =>
                              formatCurrency(locale, line.unitPriceMinor ?? 0, currency),
                            )
                          : e.pricedOnSave}
                      </p>
                    </div>
                    <QuantityInput
                      id={boxId(lineKey(line))}
                      label={e.quantity.replace("{title}", () => line.title)}
                      value={line.quantity}
                      readOnly={!editable}
                      onChange={(quantity) =>
                        onChange((current) =>
                          current.map((l) => (sameLine(l, line) ? { ...l, quantity } : l)),
                        )
                      }
                      onRefused={(refused) => {
                        const key = lineKey(line);
                        if (refused) held.current.add(key);
                        else held.current.delete(key);
                        onRefused?.(key, refused);
                      }}
                      error={t.formErrors.wholeNumber}
                      resetKey={resetKey}
                    />
                    {editable && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={e.remove.replace("{title}", () => line.title)}
                        onClick={() =>
                          onChange((current) => current.filter((l) => !sameLine(l, line)))
                        }
                      >
                        <XIcon aria-hidden="true" />
                      </Button>
                    )}
                  </div>
                  {error !== undefined && (
                    <p role="alert" className="text-destructive text-sm">
                      {error}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </CardContent>
      {picker !== null && (
        <DraftProductPicker
          initialQuery={picker.query}
          onAdd={add}
          onClose={() => setPicker(null)}
          onCloseAutoFocus={(event) => {
            if (wanted.current === null) return;
            event.preventDefault();
            document.getElementById(boxId(wanted.current))?.focus();
            wanted.current = null;
          }}
          t={t}
          locale={locale}
        />
      )}
    </Card>
  );
}

/** A typed quantity ("3", "١٢") as a whole number 1–9999, else null. */
function quantityOf(text: string): number | null {
  const digits = plainAmount(text) ?? "";
  if (!/^\d{1,4}$/.test(digits)) return null;
  const quantity = Number(digits);
  return quantity >= 1 && quantity <= MAX_QUANTITY ? quantity : null;
}

/**
 * A quantity the merchant can clear and retype, in any digit script (a text field: a number field
 * drops Arabic-Indic digits): only whole numbers 1–9999 reach the form. Any other text ("3.5",
 * "3,5", "0") stays in the box with its message, and `onRefused` holds the save. An emptied box holds
 * the save too: quietly while the merchant is still in it, with the message once it has been left. It
 * never takes a number back, which would be one passed on the way ("35" erased leaves "3"). There is
 * no `maxLength`: the browser would cut a long paste to a shorter quantity that reads fine.
 */
function QuantityInput({
  id,
  label,
  value,
  readOnly,
  onChange,
  onRefused,
  error,
  resetKey,
}: {
  readonly id: string;
  readonly resetKey: number;
  readonly label: string;
  readonly value: number;
  readonly readOnly: boolean;
  readonly onChange: (quantity: number) => void;
  readonly onRefused: (refused: boolean) => void;
  readonly error: string;
}) {
  const [text, setText] = useState(String(value));
  /** The box was left holding text that does not read; typing a number that does clears it. */
  const [left, setLeft] = useState(false);
  useEffect(() => {
    setText(String(value));
    setLeft(false);
  }, [value, resetKey]);
  const unread = quantityOf(text) === null;
  const refused = unread && (left || text.trim() !== "");
  const report = useRef(onRefused);
  useEffect(() => {
    report.current = onRefused;
  });
  useEffect(() => {
    report.current(unread);
    return () => report.current(false);
  }, [unread]);
  const errorId = useId();
  return (
    <div className="flex flex-col gap-1">
      <Input
        id={id}
        type="text"
        inputMode="numeric"
        dir="ltr"
        aria-label={label}
        aria-invalid={refused || undefined}
        aria-describedby={refused ? errorId : undefined}
        readOnly={readOnly}
        value={text}
        className="w-24"
        onChange={(event) => {
          setText(event.target.value);
          const quantity = quantityOf(event.target.value);
          if (quantity === null) return;
          setLeft(false);
          onChange(quantity);
        }}
        onBlur={() => {
          if (unread) setLeft(true);
          else setText(String(value));
        }}
      />
      {refused && (
        <p id={errorId} role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
