import type { ReactNode } from "react";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import {
  lineLabel,
  type CustomDiscountDto,
  type OrderEditedLineDto,
  type OrderEditRecordDto,
} from "@/lib/orders/order-edit";
import { isolateName } from "@/lib/orders/order-timeline";
import type { Dictionary } from "@/messages/en";
import { sentence } from "./returns/sentence";

/** "Ahmed edited this order", the way the other staff lines read. */
export const editTitle = (edit: OrderEditRecordDto, t: Dictionary): ReactNode =>
  sentence(t.orderEdit.timeline.title, {
    name: isolateName(edit.staffName ?? t.orderEdit.timeline.staff),
  });

/** What one edit did: lines added, removed and changed, the discount, the fee, the total before and after, and why. */
export function OrderEditDetails({
  edit,
  currency,
  t,
  locale,
}: {
  readonly edit: OrderEditRecordDto;
  readonly currency: string;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const k = t.orderEdit.timeline;
  const money = (minor: number) => isolateName(formatCurrency(locale, minor, currency));
  const say = (template: string, line: OrderEditedLineDto) =>
    sentence(template, {
      item: isolateName(lineLabel(line)),
      count: String(line.from === 0 ? line.to : line.from),
      from: String(line.from),
      to: String(line.to),
    });
  const nameOf = ({ reason }: CustomDiscountDto) =>
    isolateName(reason ?? t.orderEdit.custom.defaultName);
  const valueOf = ({ valueType, value }: CustomDiscountDto) =>
    valueType === "percentage" ? isolateName(`${value}%`) : money(value);
  const named = (terms: CustomDiscountDto) => `${nameOf(terms)} (${valueOf(terms)})`;
  // nothing is sent when only what it takes off moved
  const discount = (): ReactNode[] => {
    const { customDiscountFrom: from, customDiscountTo: to } = edit;
    if (to) {
      return [
        from
          ? sentence(k.discountChanged, { from: named(from), to: named(to) })
          : sentence(k.discountAdded, {
              name: nameOf(to),
              value: valueOf(to),
              amount: money(to.amountMinor),
            }),
      ];
    }
    return from ? [sentence(k.discountRemoved, { name: nameOf(from) })] : [];
  };
  const said = [
    ...edit.added.map((line) => say(k.added, line)),
    ...edit.removed.map((line) => say(k.removed, line)),
    ...edit.changed.map((line) => say(k.changed, line)),
    ...discount(),
    ...(edit.shippingFrom === undefined || edit.shippingTo === undefined
      ? []
      : [sentence(k.shipping, { from: money(edit.shippingFrom), to: money(edit.shippingTo) })]),
    sentence(k.total, { from: money(edit.beforeTotalMinor), to: money(edit.afterTotalMinor) }),
  ];
  return (
    <>
      {said.map((words, index) => (
        // two lines may read the same: two old lines of one product
        <p key={index} className="break-words text-sm">
          {words}
        </p>
      ))}
      {edit.reason !== null && (
        <p dir="auto" className="whitespace-pre-wrap break-words text-sm">
          {edit.reason}
        </p>
      )}
    </>
  );
}
