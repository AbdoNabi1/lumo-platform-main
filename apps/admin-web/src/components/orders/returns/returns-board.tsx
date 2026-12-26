"use client";

import { useCallback, useRef, useState } from "react";
import { Card, CardContent } from "@platform/ui";
import type { Locale } from "@/lib/i18n";
import type { ReturnActionPermissions } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";
import type { ReturnListDto, ReturnV2Dto } from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import type { OrderFacts } from "./accept-rules";
import { CreateReturnForm, type CreateLine } from "./create-return-form";
import { DialogSlotContext } from "./dialog-slot";
import { ReturnCard } from "./return-card";
import type { ReturnIdentity } from "./use-return-operation";

/**
 * The rows now, with those that have left the readable list kept where they were: a return's number is stable while the
 * screen is open, and an owner with something outstanding keeps its card.
 */
function merged(
  before: readonly ReturnV2Dto[],
  now: readonly ReturnV2Dto[],
): readonly ReturnV2Dto[] {
  const rows = [...now];
  const present = new Set(now.map((row) => canonicalRef(row.id)));
  before.forEach((row, index) => {
    if (!present.has(canonicalRef(row.id))) rows.splice(Math.min(index, rows.length), 0, row);
  });
  return rows;
}

/** An order line as the order read names it. */
export interface OrderLineName {
  readonly ref: string;
  readonly name: string;
  readonly variantTitle: string | null;
  /** What the order sold; absent where the read does not carry it. */
  readonly productRef?: string;
  readonly variantRef?: string | null;
}

/**
 * Every return of the order, oldest first, and the create form. The last list that was read stays on screen when a
 * refresh cannot read it: the owners must survive it, and nothing new may start until it can be read again.
 */
export function ReturnsBoard({
  orderId,
  list,
  orderLines,
  permissions,
  identity,
  locale,
  currency,
  t,
}: {
  readonly orderId: string;
  readonly currency: string;
  /** `null` when this read failed. */
  readonly list: ReturnListDto | null;
  readonly orderLines: readonly OrderLineName[];
  readonly permissions: ReturnActionPermissions;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const copy = t.returnScreen;
  const [held, setHeld] = useState(() => ({ list, rows: list?.items ?? [] }));
  if (list !== null && list !== held.list) {
    setHeld({ list, rows: merged(held.rows, list.items) });
  }
  const shown = list ?? held.list;
  /** `return|owner` for every operation that still has something to show. */
  const [outstanding, setOutstanding] = useState<ReadonlySet<string>>(new Set());
  const onOutstanding = useCallback((returnId: string, owner: string, value: boolean) => {
    setOutstanding((previous) => {
      const next = new Set(previous);
      if (value) next.add(`${returnId}|${owner}`);
      else next.delete(`${returnId}|${owner}`);
      return next;
    });
  }, []);
  const dialogSlot = useRef<string | null>(null);
  const kept = (returnId: string) =>
    [...outstanding].some((entry) => entry.startsWith(`${returnId}|`));

  const notice = (text: string, role: "alert" | "note" = "note") => (
    <Card>
      <CardContent className="text-muted-foreground py-4 text-sm">
        <p role={role}>{text}</p>
      </CardContent>
    </Card>
  );

  if (shown === null) {
    // no owner is mounted to say anything of a saved attempt: a lost refund must still be checked first
    return (
      <>
        {notice(copy.unavailable)}
        <p className="text-muted-foreground text-sm">{copy.refundUnread}</p>
      </>
    );
  }

  const names = Object.fromEntries(orderLines.map((line) => [canonicalRef(line.ref), line]));
  const lines: readonly CreateLine[] = shown.returnable.map((line) => {
    const named = orderLines.find(
      (other) => canonicalRef(other.ref) === canonicalRef(line.orderItemRef),
    );
    return {
      ref: line.orderItemRef,
      name: named?.name ?? line.productRef,
      variantTitle: named?.variantTitle ?? null,
      ordered: line.ordered,
      available: line.available,
      blocked: line.blocked,
    };
  });
  /** Only this return's own lines and an order-wide block count; never what is left to return. */
  const factsOf = (returnRequest: ReturnV2Dto): OrderFacts => ({
    capacityBlocked:
      shown.unreadable.length > 0 ||
      returnRequest.items.some((item) =>
        shown.returnable.some(
          (line) =>
            line.blocked && canonicalRef(line.orderItemRef) === canonicalRef(item.orderItemRef),
        ),
      ),
    lineMismatch: returnRequest.items.some((item) => {
      const sold = names[canonicalRef(item.orderItemRef)];
      if (sold === undefined) return true;
      // compared only where both sides carry it; anything else is the server's to judge
      if (sold.productRef && item.productRef && sold.productRef !== item.productRef) return true;
      return Boolean(sold.variantRef && item.variantRef && sold.variantRef !== item.variantRef);
    }),
  });
  const identified = Boolean(identity.tenantId) && Boolean(identity.principalId);
  const present = new Set(shown.items.map((item) => item.id));
  const newest = shown.items.at(-1)?.id;
  const cards = held.rows
    .map((returnRequest, index) => ({ returnRequest, number: index + 1 }))
    .filter(({ returnRequest }) => present.has(returnRequest.id) || kept(returnRequest.id));
  // only a fresh, readable, open and really empty list is "no returns"
  const empty =
    list !== null &&
    cards.length === 0 &&
    list.items.length === 0 &&
    list.unreadable.length === 0 &&
    list.blocked === null &&
    list.createRefusal === null;

  return (
    <DialogSlotContext.Provider value={dialogSlot}>
      <div className="flex flex-col gap-6">
        {!identified && notice(copy.identityMissing, "alert")}
        {list === null && notice(copy.unavailable)}
        {shown.unreadable.length > 0 && (
          <Card>
            <CardContent className="flex flex-col gap-1 py-4 text-sm">
              <p role="note">{copy.unreadable}</p>
              <ul className="text-muted-foreground font-mono text-xs">
                {shown.unreadable.map((row) => (
                  <li key={row.returnId}>
                    <bdi dir="ltr">{row.returnId}</bdi>
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
        {shown.blocked !== null && notice(copy.blocked)}
        {shown.createRefusal !== null && notice(copy.createRefused)}
        {empty && notice(copy.empty)}
        {cards.map(({ returnRequest, number }) => (
          <ReturnCard
            key={returnRequest.id}
            orderId={orderId}
            returnRequest={returnRequest}
            number={number}
            names={names}
            facts={factsOf(returnRequest)}
            identity={identity}
            permissions={permissions}
            fresh={list !== null}
            gone={!present.has(returnRequest.id)}
            newest={returnRequest.id === newest}
            onOutstanding={onOutstanding}
            locale={locale}
            currency={currency}
            t={t}
          />
        ))}
        <CreateReturnForm
          orderId={orderId}
          identity={identity}
          lines={lines}
          permitted={permissions.canCreate}
          fresh={list !== null}
          canStart={list !== null && list.createRefusal === null}
          // a link needs a read that succeeded just now
          returnIds={list === null ? [] : list.items.map((item) => item.id)}
          t={t}
        />
      </div>
    </DialogSlotContext.Provider>
  );
}
