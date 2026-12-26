"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Input } from "@platform/ui";
import { ProductThumb } from "@/components/products/product-thumb";
import { normalizeDigits } from "@/lib/products/money";

/** The API's per-line cap (`MAX_DRAFT_LINE_QUANTITY`, and an edited order's `MAX_ORDER_EDIT_QUANTITY`). */
export const MAX_QUANTITY = 9999;

/**
 * One product line: picture, name, variant and SKU, price, and the caller's controls. Used by the draft editor and by
 * the edit of an order. A name wraps and is never cut, so that two products can be told apart; on a narrow screen the
 * controls take their own row under the text.
 */
export function ProductLineRow({
  imageUrl,
  title,
  variantTitle,
  sku,
  price,
  badge,
  struck = false,
  children,
}: {
  readonly imageUrl: string | null;
  readonly title: string;
  readonly variantTitle: string | null;
  readonly sku: string | null;
  readonly price: ReactNode;
  /** Beside the name: "New", "Removed". */
  readonly badge?: ReactNode;
  /** A line that is going away stays on screen, struck through. */
  readonly struck?: boolean;
  readonly children: ReactNode;
}) {
  const through = struck ? " line-through" : "";
  return (
    <div className="flex flex-wrap items-center gap-3">
      <ProductThumb url={imageUrl} alt="" className="size-12" />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-x-2">
          <span className={`min-w-0 break-words font-medium${through}`}>
            <bdi>{title}</bdi>
          </span>
          {badge}
        </p>
        <p className={`text-muted-foreground break-words text-sm${through}`}>
          <bdi>
            {[variantTitle, sku].filter((part) => part !== null && part !== "").join(" · ")}
          </bdi>
        </p>
        <p className={`text-muted-foreground text-sm tabular-nums${through}`}>{price}</p>
      </div>
      <div className="flex w-full items-center justify-end gap-3 sm:w-auto">{children}</div>
    </div>
  );
}

/** A typed quantity ("3", "١٢") as a whole number 1–9999, else null. */
function quantityOf(text: string): number | null {
  const digits = normalizeDigits(text.trim());
  if (!/^\d{1,4}$/.test(digits)) return null;
  const quantity = Number(digits);
  return quantity >= 1 && quantity <= MAX_QUANTITY ? quantity : null;
}

/**
 * A quantity the merchant can clear and retype, in any digit script (a text field: a number field
 * drops Arabic-Indic digits): only whole numbers 1–9999 reach the form.
 */
export function QuantityInput({
  label,
  value,
  readOnly,
  onChange,
  invalid,
  describedBy,
}: {
  readonly label: string;
  readonly value: number;
  readonly readOnly: boolean;
  readonly onChange: (quantity: number) => void;
  readonly invalid?: boolean;
  readonly describedBy?: string | undefined;
}) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <Input
      type="text"
      inputMode="numeric"
      dir="ltr"
      maxLength={4}
      aria-label={label}
      aria-invalid={invalid || undefined}
      aria-describedby={describedBy}
      readOnly={readOnly}
      value={text}
      className="w-24"
      onChange={(event) => {
        setText(event.target.value);
        const quantity = quantityOf(event.target.value);
        if (quantity !== null) onChange(quantity);
      }}
      onBlur={() => setText(String(value))}
    />
  );
}
