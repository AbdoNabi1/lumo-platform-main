import { Fragment, type ReactNode } from "react";
import type { FulfillmentItemDto } from "@/lib/api/fulfillment";
import { labelFulfilmentItem, type NamedOrderLine } from "@/lib/fulfillment/item-label";
import type { Dictionary } from "@/messages/en";

/** Fills `{key}` placeholders with nodes, in the order the language's template puts them (RTL-safe). */
function fill(template: string, values: Readonly<Record<string, ReactNode>>): ReactNode[] {
  return template.split(/(\{[a-z]+\})/).map((part, index) => {
    const key = /^\{([a-z]+)\}$/.exec(part)?.[1];
    return key !== undefined && Object.hasOwn(values, key) ? (
      <Fragment key={index}>{values[key]}</Fragment>
    ) : (
      part
    );
  });
}

/**
 * "{qty} × {name}" for each item of ONE fulfilment, named from the order's lines (never from the raw product
 * id). A legacy item that cannot be named without guessing says so plainly; a legacy one carries a marker.
 * The product name sits in `<bdi dir="auto">` so a mixed-script title never reorders the quantity.
 */
export function FulfilmentItemsList({
  items,
  lines,
  t,
}: {
  readonly items: readonly FulfillmentItemDto[];
  readonly lines: readonly NamedOrderLine[];
  readonly t: Dictionary;
}) {
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {items.map((item, index) => {
        const label = labelFulfilmentItem(item, lines);
        return (
          <li
            key={`${item.orderItemRef ?? item.productRef}-${index}`}
            className="flex flex-wrap gap-x-2"
          >
            <span>
              {fill(t.fulfillmentCard.itemsLine, {
                qty: <span className="tabular-nums">{label.quantity}</span>,
                name: <bdi dir="auto">{label.name ?? t.fulfillmentCard.unknownItem}</bdi>,
              })}
            </span>
            {label.variantTitle !== null && (
              <span className="text-muted-foreground">
                <bdi dir="auto">{label.variantTitle}</bdi>
              </span>
            )}
            {label.legacy && (
              <span className="text-muted-foreground text-xs">{t.fulfillmentCard.legacyItem}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
