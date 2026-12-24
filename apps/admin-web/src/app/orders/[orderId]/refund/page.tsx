import type { ReactNode } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { REFUND_TITLE_ID } from "@/components/orders/order-focus";
import { OrderStatePanel } from "@/components/orders/order-state-panel";
import { RefundForm } from "@/components/orders/refund/refund-form";
import { fetchRefundContext } from "@/lib/api/order-refunds";
import { fetchOrder } from "@/lib/api/orders";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { orderActionPermissionsFor } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";

/** A provider can take up to 30 s to answer a refund. */
export const maxDuration = 90;

interface OrderRefundPageProps {
  readonly params: Promise<{ readonly orderId: string }>;
}

/**
 * Wave 3b-2b — the refund page of one order. The order is read first, so a 404 from the refund read means an older API:
 * the page then says the server needs an update, and never falls back to refunding the whole order.
 */
export default async function OrderRefundPage({ params }: OrderRefundPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId } = await params;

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
        // the re-read after a lost refund can land here, without the form that said it was lost
        note={missing || denied ? undefined : t.returnScreen.refundUnread}
        backLabel={t.orderDetail.back}
      />,
    );
  }

  const { order } = result;
  const back = { backLabel: t.refundPage.back, backHref: `/orders/${order.id}` };
  const session = await readSession();
  if (!orderActionPermissionsFor(highestRole(session?.roles ?? [])).canRefund) {
    return shell(<OrderStatePanel icon={locked} message={t.refundPage.locked} {...back} />);
  }

  const read = await fetchRefundContext(order.id);
  if (read.outcome === "unauthorized") {
    return shell(<OrderStatePanel icon={locked} message={t.orderDetail.unauthorized} {...back} />);
  }
  if (read.outcome !== "ok") {
    const outdated = read.outcome === "outdated";
    return shell(
      <OrderStatePanel
        icon={failed}
        message={outdated ? t.refundPage.outdated : t.refundPage.unavailable}
        note={outdated ? undefined : t.returnScreen.refundUnread}
        {...back}
      />,
    );
  }
  if (read.context.provider === null) {
    return shell(<OrderStatePanel icon={failed} message={t.refundPage.noPayment} {...back} />);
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
        <h1 id={REFUND_TITLE_ID} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
          {t.refundPage.title}
        </h1>
        <p className="text-muted-foreground mt-1 text-sm">
          <bdi dir="ltr">#{order.orderNumber}</bdi>
        </p>
      </div>
      <RefundForm
        // another shop, person or order starts over: no draft or request crosses
        key={JSON.stringify([identity.tenantId, identity.principalId, canonicalRef(order.id)])}
        context={read.context}
        identity={identity}
        locale={locale}
        t={t}
      />
    </div>,
  );
}
