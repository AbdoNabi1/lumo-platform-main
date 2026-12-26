import type { ReactNode } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { LegacyReturn } from "@/components/orders/order-returns-card";
import { ReturnsBoard } from "@/components/orders/returns/returns-board";
import { RETURNS_TITLE_ID } from "@/components/orders/returns/page-title";
import { fetchOrder } from "@/lib/api/orders";
import { fetchReturnsByOrder } from "@/lib/api/returns";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { returnActionPermissionsFor } from "@/lib/orders/order-views";
import { canonicalRef } from "@/lib/returns/check";

interface OrderReturnsPageProps {
  readonly params: Promise<{ readonly orderId: string }>;
}

/**
 * The returns screen of one order (wave 3b-1b-3): every return, oldest first, the create form, and the only owners of
 * return operations. The order is read first, so a 404 from the plural read means an older API: that shows the single
 * old read, read-only. The tenant and the principal come from the server's session, the permissions from its role; no
 * token, role list or email reaches the client.
 */
export default async function OrderReturnsPage({ params }: OrderReturnsPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId } = await params;

  // a body cut off on the way rejects instead of answering: the same panel, with its Payments note
  const orderResult = await fetchOrder(orderId).catch(() => ({
    outcome: "error" as const,
    message: t.orderDetail.error,
  }));

  if (orderResult.outcome !== "ok") {
    const icon =
      orderResult.outcome === "unauthorized" ? (
        <LockIcon aria-hidden="true" className="size-5" />
      ) : orderResult.outcome === "not_found" ? (
        <SearchXIcon aria-hidden="true" className="size-5" />
      ) : (
        <AlertTriangleIcon aria-hidden="true" className="size-5" />
      );
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <StatePanel
          icon={icon}
          message={
            orderResult.outcome === "unauthorized"
              ? t.orderDetail.unauthorized
              : orderResult.outcome === "not_found"
                ? t.orderDetail.notFound
                : t.orderDetail.error
          }
          // the refresh after a lost refund can land here, without the card that carried the warning
          note={orderResult.outcome === "error" ? t.returnScreen.refundUnread : null}
          backLabel={t.orderDetail.back}
        />
      </AppShell>
    );
  }

  const order = orderResult.order;
  const read = await fetchReturnsByOrder(orderId);
  const orderLines = order.items.map((item) => ({
    ref: item.id,
    name: item.name,
    variantTitle: item.variantTitle,
    productRef: item.productId,
    variantRef: item.variantRef,
  }));

  let body: ReactNode;
  if (read.outcome === "legacy") {
    body = await LegacyReturn({ orderId, orderLines, t, locale });
  } else {
    const session = await readSession();
    body = (
      <ReturnsBoard
        // another tenant, person or order starts over: no draft, list or request crosses
        key={JSON.stringify([
          session?.tenantId ?? null,
          session?.principalId ?? null,
          canonicalRef(orderId),
        ])}
        orderId={orderId}
        list={read.outcome === "ok" ? read.list : null}
        currency={order.currency}
        orderLines={orderLines}
        permissions={returnActionPermissionsFor(highestRole(session?.roles ?? []))}
        identity={{
          tenantId: session?.tenantId ?? null,
          principalId: session?.principalId ?? null,
        }}
        locale={locale}
        t={t}
      />
    );
  }

  return (
    <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <div>
          <Button variant="ghost" size="sm" asChild className="-ms-2 mb-2">
            <Link href={`/orders/${orderId}`}>
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {t.returnScreen.back}
            </Link>
          </Button>
          <h1 id={RETURNS_TITLE_ID} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
            {t.returnScreen.title}
          </h1>
          <p className="text-muted-foreground mt-1 text-sm">
            <bdi dir="ltr">#{order.orderNumber}</bdi>
          </p>
        </div>
        {body}
      </div>
    </AppShell>
  );
}

/** Same shell as the order page's own `StatePanel`: without the order there is nothing on this screen to show. */
function StatePanel({
  icon,
  message,
  note,
  backLabel,
}: {
  readonly icon: ReactNode;
  readonly message: string;
  readonly note: string | null;
  readonly backLabel: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-12">
      <Card>
        <CardContent className="text-muted-foreground flex flex-col items-center gap-4 px-4 py-12 text-center sm:px-5">
          {icon}
          <p role="note">{message}</p>
          {note !== null && <p>{note}</p>}
          <Button variant="outline" asChild>
            <Link href="/orders">
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {backLabel}
            </Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
