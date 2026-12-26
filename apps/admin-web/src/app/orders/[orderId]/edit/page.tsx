import type { ReactNode } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { OrderEditForm } from "@/components/orders/edit/order-edit-form";
import { ORDER_EDIT_TITLE_ID } from "@/components/orders/order-focus";
import { OrderStatePanel } from "@/components/orders/order-state-panel";
import { fetchOrder } from "@/lib/api/orders";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { orderEditBlockOf, orderEditFactsOf } from "@/lib/orders/order-edit";
import { orderActionPermissionsFor } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";

interface OrderEditPageProps {
  readonly params: Promise<{ readonly orderId: string }>;
}

/**
 * Wave 3b-4a — the edit page of one unpaid cash order. Who may not edit, an order that may not be edited and an API
 * that does not know edits each say so, with a way back.
 */
export default async function OrderEditPage({ params }: OrderEditPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId } = await params;
  const k = t.orderEdit;

  const shell = (body: ReactNode) => (
    <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
      {body}
    </AppShell>
  );
  const locked = <LockIcon aria-hidden="true" className="size-5" />;
  const failed = <AlertTriangleIcon aria-hidden="true" className="size-5" />;

  const result = await fetchOrder(orderId);
  if (result.outcome !== "ok") {
    const missing = result.outcome === "not_found";
    const denied = result.outcome === "unauthorized";
    return shell(
      <OrderStatePanel
        icon={
          missing ? <SearchXIcon aria-hidden="true" className="size-5" /> : denied ? locked : failed
        }
        message={
          missing
            ? t.orderDetail.notFound
            : denied
              ? t.orderDetail.unauthorized
              : t.orderDetail.error
        }
        // a reload after a lost save can land here, without the form that said it was lost
        note={missing || denied ? undefined : k.unread}
        backLabel={t.orderDetail.back}
      />,
    );
  }

  const { order } = result;
  const back = { backLabel: k.back, backHref: `/orders/${order.id}` };
  const session = await readSession();
  if (!orderActionPermissionsFor(highestRole(session?.roles ?? [])).canEdit) {
    return shell(<OrderStatePanel icon={locked} message={k.locked} {...back} />);
  }
  const facts = orderEditFactsOf(order);
  if (facts === null) {
    const blockedBy = orderEditBlockOf(order.edit?.blockedBy);
    const message =
      order.edit === undefined || order.edit.allowed
        ? order.totals === null
          ? k.blocked.unsupported
          : k.outdated
        : blockedBy === undefined
          ? k.unreadable
          : k.blocked[blockedBy];
    return shell(<OrderStatePanel icon={failed} message={message} {...back} />);
  }

  const identity = {
    tenantId: session?.tenantId ?? null,
    principalId: session?.principalId ?? null,
  };
  return shell(
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
      <div>
        <Button variant="ghost" size="sm" asChild className="-ms-2 mb-2">
          <Link href={back.backHref}>
            <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
            {back.backLabel}
          </Link>
        </Button>
        <h1
          id={ORDER_EDIT_TITLE_ID}
          tabIndex={-1}
          className="text-2xl font-semibold tracking-tight"
        >
          {k.title}
        </h1>
        <p className="text-muted-foreground mt-1 text-sm">
          <bdi dir="ltr">#{order.orderNumber}</bdi>
        </p>
      </div>
      <OrderEditForm
        // another shop, person or order starts over: no draft or request crosses
        key={JSON.stringify([identity.tenantId, identity.principalId, canonicalRef(order.id)])}
        facts={facts}
        identity={identity}
        locale={locale}
        t={t}
      />
    </div>,
  );
}
