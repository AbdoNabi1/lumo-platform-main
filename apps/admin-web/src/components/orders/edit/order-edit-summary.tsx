"use client";

import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { OrderEditPreview, OrderEditTotals } from "@/lib/orders/order-edit";
import type { Dictionary } from "@/messages/en";

/** Before and after, as the server works them out. Never an old total beside new lines. */
export function OrderEditSummaryTable({
  preview,
  t,
  locale,
}: {
  readonly preview: OrderEditPreview;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const k = t.orderEdit;
  const { before, after, currency } = preview;
  const money = (minor: number) => formatCurrency(locale, minor, currency);
  // In the table an amount may break after its currency, which `Intl` forbids: the grid gives each amount its whole
  // width first, so that happens only when nothing else fits.
  const cell = (text: string) => text.replace(/\u00a0/g, " ");
  const discount = (totals: OrderEditTotals) => totals.discountMinor + totals.shippingDiscountMinor;
  const rows: readonly (readonly [string, (totals: OrderEditTotals) => string])[] = [
    [k.subtotal, (totals) => money(totals.subtotalMinor)],
    [k.discount, (totals) => money(-discount(totals) || 0)],
    [k.shippingLine, (totals) => money(totals.shippingMinor)],
    [after.taxIncluded ? k.taxIncluded : k.tax, (totals) => money(totals.taxMinor)],
    [k.total, (totals) => money(totals.totalMinor)],
  ];
  return (
    <div className="flex flex-col gap-2 text-sm">
      {/* a grid, not table layout: the labels wrap before any amount does */}
      <table className="grid w-full grid-cols-[minmax(min-content,1fr)_auto_auto] items-baseline gap-x-3 tabular-nums">
        <thead className="contents">
          <tr className="text-muted-foreground contents">
            <td />
            <th scope="col" className="text-end font-normal">
              {k.before}
            </th>
            <th scope="col" className="text-end font-normal">
              {k.after}
            </th>
          </tr>
        </thead>
        <tbody className="contents">
          {rows.map(([label, value]) => (
            <tr key={label} className="contents">
              <th scope="row" className="py-0.5 text-start font-normal">
                {label}
              </th>
              <td className="text-muted-foreground text-end">
                <bdi>{cell(value(before))}</bdi>
              </td>
              <td className="text-end font-medium">
                <bdi>{cell(value(after))}</bdi>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="flex flex-wrap items-baseline justify-between gap-2 font-medium">
        <span>{k.collect}</span>
        <bdi data-testid="collect-after" className="tabular-nums">
          {money(after.totalMinor)}
        </bdi>
      </p>
    </div>
  );
}
