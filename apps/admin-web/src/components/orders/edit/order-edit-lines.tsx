"use client";

import { XIcon } from "lucide-react";
import { Badge, Button } from "@platform/ui";
import { ProductLineRow, QuantityInput } from "@/components/draft-orders/product-line";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import {
  lineLabel,
  shortageOf,
  type OrderEditLine,
  type OrderEditPreview,
  type OrderEditShortage,
} from "@/lib/orders/order-edit";
import type { Dictionary } from "@/messages/en";
import { fill } from "../refund/refund-field";

/** One row per line: kept, removed (struck through, with Undo) or new (with today's price). */
export function OrderEditLines({
  lines,
  preview,
  shortages,
  currency,
  idOf,
  onQuantity,
  onRemove,
  onUndo,
  t,
  locale,
}: {
  readonly lines: readonly OrderEditLine[];
  /** The preview of exactly these lines, when there is one. */
  readonly preview: OrderEditPreview | undefined;
  readonly shortages: readonly OrderEditShortage[];
  readonly currency: string;
  /** The DOM id of a control of this line. */
  readonly idOf: (line: OrderEditLine, control: string) => string;
  readonly onQuantity: (line: OrderEditLine, quantity: number) => void;
  readonly onRemove: (line: OrderEditLine) => void;
  readonly onUndo: (line: OrderEditLine) => void;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const k = t.orderEdit;
  const money = (minor: number) => formatCurrency(locale, minor, currency);

  /** A kept line keeps the price it was sold at; a new one is priced by the server, as the preview says. */
  const priceOf = (line: OrderEditLine): string => {
    if (line.orderItemId !== null) {
      return fill(k.soldPrice, { price: money(line.unitPriceMinor ?? 0) });
    }
    const priced = preview?.lines.find(
      (one) => one.orderItemId === null && one.variantId === line.variantId,
    );
    const minor = priced?.unitPriceMinor ?? line.unitPriceMinor;
    return minor === null ? k.priceUnknown : fill(k.catalogPrice, { price: money(minor) });
  };

  return (
    <ul className="flex flex-col gap-3">
      {lines.map((line) => {
        const alike = lines.some((other) => other.key !== line.key && other.name === line.name);
        const label = lineLabel({ ...line, sku: alike ? line.sku : null });
        const shortage = shortageOf(line, shortages);
        const problem = idOf(line, "shortage");
        return (
          <li key={line.key} className="flex flex-col gap-1">
            <ProductLineRow
              imageUrl={line.imageUrl}
              title={line.name}
              variantTitle={line.variantTitle}
              sku={line.sku}
              price={priceOf(line)}
              struck={line.removed}
              badge={
                line.removed ? (
                  <Badge variant="neutral">{k.removedBadge}</Badge>
                ) : line.orderItemId === null ? (
                  <Badge variant="neutral">{k.newBadge}</Badge>
                ) : undefined
              }
            >
              {line.removed ? (
                <Button
                  id={idOf(line, "undo")}
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={fill(k.undo, { item: label })}
                  onClick={() => onUndo(line)}
                >
                  {k.undoShort}
                </Button>
              ) : (
                <>
                  <QuantityInput
                    label={fill(k.quantity, { item: label })}
                    value={line.quantity}
                    readOnly={false}
                    invalid={shortage !== undefined}
                    describedBy={shortage === undefined ? undefined : problem}
                    onChange={(quantity) => onQuantity(line, quantity)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={fill(k.remove, { item: label })}
                    onClick={() => onRemove(line)}
                  >
                    <XIcon aria-hidden="true" />
                  </Button>
                </>
              )}
            </ProductLineRow>
            {shortage !== undefined && (
              <p id={problem} className="text-destructive text-sm">
                {fill(k.shortage, {
                  requested: String(shortage.requested),
                  available: String(shortage.available),
                })}
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
