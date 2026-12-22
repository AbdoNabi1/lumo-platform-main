"use client";

import { useState } from "react";
import { Card, CardContent } from "@platform/ui";
import type { Locale } from "@/lib/i18n";
import type { ReturnActionPermissions } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";
import type { ReturnListDto } from "@/lib/returns/list-dto";
import type { Dictionary } from "@/messages/en";
import { CreateReturnForm, type CreateLine } from "./create-return-form";
import { ReturnCard } from "./return-card";
import type { ReturnIdentity } from "./use-return-operation";

/** An order line as the order read names it. */
export interface OrderLineName {
  readonly ref: string;
  readonly name: string;
  readonly variantTitle: string | null;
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
  t,
}: {
  readonly orderId: string;
  /** `null` when this read failed. */
  readonly list: ReturnListDto | null;
  readonly orderLines: readonly OrderLineName[];
  readonly permissions: ReturnActionPermissions;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const copy = t.returnScreen;
  const [held, setHeld] = useState(list);
  if (list !== null && list !== held) setHeld(list);
  const shown = list ?? held;

  const notice = (text: string, role: "alert" | "note" = "note") => (
    <Card>
      <CardContent className="text-muted-foreground py-4 text-sm">
        <p role={role}>{text}</p>
      </CardContent>
    </Card>
  );

  if (shown === null) return notice(copy.unavailable);

  const names = Object.fromEntries(orderLines.map((line) => [canonicalRef(line.ref), line.name]));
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
  const identified = Boolean(identity.tenantId) && Boolean(identity.principalId);

  return (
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
      {shown.items.length === 0 && shown.unreadable.length === 0 && notice(copy.empty)}
      {shown.items.map((returnRequest, index) => (
        <ReturnCard
          key={returnRequest.id}
          orderId={orderId}
          returnRequest={returnRequest}
          number={index + 1}
          names={names}
          identity={identity}
          permissions={permissions}
          fresh={list !== null}
          locale={locale}
          t={t}
        />
      ))}
      {permissions.canCreate && (
        <CreateReturnForm
          orderId={orderId}
          identity={identity}
          lines={lines}
          canStart={list !== null && list.createRefusal === null}
          returnIds={shown.items.map((item) => item.id)}
          t={t}
        />
      )}
    </div>
  );
}
