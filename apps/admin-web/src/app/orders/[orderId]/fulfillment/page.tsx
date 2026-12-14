import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { FulfillItemsButton } from "@/components/orders/fulfill-items-button";
import { FulfillmentSummary } from "@/components/orders/order-fulfillment-card";
import { FulfillmentLifecycleActions } from "@/components/orders/fulfillment-lifecycle-actions";
import { OrderStatePanel } from "@/components/orders/order-state-panel";
import { fetchFulfillmentByOrder, fetchFulfillmentsByOrder } from "@/lib/api/fulfillment";
import { fetchOrder } from "@/lib/api/orders";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { orderAllowsManualShipping } from "@/lib/orders/order-shippable";
import { orderActionPermissionsFor } from "@/lib/orders/order-views";
import { partialMode } from "@/lib/orders/partial-mode";

interface OrderFulfillmentPageProps {
  readonly params: Promise<{ readonly orderId: string }>;
}

/**
 * The OLD fulfilment route, kept for bookmarks and old links (wave 3b-1b-2, R7). Redirect rules — none can loop:
 *
 * 1. The order is read first; `unauthorized` / `not_found` / `error` are explicit panels, never a redirect.
 * 2. An old API (`partialMode(order) === "unsupported"`) renders the LEGACY body: the singular read, the
 *    summary and actions of THAT fulfilment, and — when none exists — a whole-order "Fulfill items" button
 *    (no item picker: an old server cannot be asked for a partial create safely). No new route is touched.
 * 3. Otherwise the collection is read: a non-empty list redirects to the NEWEST fulfilment (the last of the
 *    oldest-first list); an empty one redirects to the order page, which IS the remaining-items creation
 *    surface; `unauthorized` / `error` / `not_found` are an explicit panel (never a redirect, never the
 *    create form).
 */
export default async function OrderFulfillmentPage({ params }: OrderFulfillmentPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId } = await params;

  const orderResult = await fetchOrder(orderId);

  if (orderResult.outcome !== "ok") {
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <OrderStatePanel
          icon={
            orderResult.outcome === "unauthorized" ? (
              <LockIcon aria-hidden="true" className="size-5" />
            ) : orderResult.outcome === "not_found" ? (
              <SearchXIcon aria-hidden="true" className="size-5" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" className="size-5" />
            )
          }
          message={
            orderResult.outcome === "unauthorized"
              ? t.orderDetail.unauthorized
              : orderResult.outcome === "not_found"
                ? t.orderDetail.notFound
                : t.orderDetail.error
          }
          backLabel={t.orderDetail.back}
        />
      </AppShell>
    );
  }

  const order = orderResult.order;

  if (partialMode(order) !== "unsupported") {
    const list = await fetchFulfillmentsByOrder(orderId);
    if (list.outcome === "ok") {
      const newest = list.fulfillments.at(-1);
      redirect(
        newest === undefined
          ? `/orders/${orderId}`
          : `/orders/${orderId}/fulfillments/${newest.id}`,
      );
    }
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <OrderStatePanel
          icon={
            list.outcome === "unauthorized" ? (
              <LockIcon aria-hidden="true" className="size-5" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" className="size-5" />
            )
          }
          message={
            list.outcome === "unauthorized"
              ? t.fulfillmentScreen.forbidden
              : t.orderDetail.fulfillmentUnavailable
          }
          backLabel={t.orderDetail.back}
          backHref={`/orders/${orderId}`}
        />
      </AppShell>
    );
  }

  // The legacy body (an old API): singular read, exactly as before — minus the old item picker.
  const fulfillmentResult = await fetchFulfillmentByOrder(orderId);
  // "Mark as shipped" is `fulfillment:ship` (operator, admin): a viewer sees no such control. An order that is
  // over or fully refunded has nothing left to ship (the API would refuse it): that gates only a NEW hand-off,
  // never the owner of one already open, refused or recorded (it survives the re-read).
  const permissions = orderActionPermissionsFor(highestRole((await readSession())?.roles ?? []));
  const orderAllowsShipping = orderAllowsManualShipping(order);

  return (
    <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <div>
          <Button variant="ghost" size="sm" asChild className="-ms-2 mb-2">
            <Link href={`/orders/${orderId}`}>
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {t.fulfillmentScreen.back}
            </Link>
          </Button>
          <h1 className="text-2xl font-semibold tracking-tight">{t.fulfillmentScreen.title}</h1>
          <p className="text-muted-foreground mt-1 text-sm">#{order.orderNumber}</p>
        </div>

        {fulfillmentResult.outcome === "ok" ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle>{t.orderDetail.fulfillment}</CardTitle>
              </CardHeader>
              <CardContent>
                <FulfillmentSummary
                  fulfillment={fulfillmentResult.fulfillment}
                  t={t}
                  locale={locale}
                />
              </CardContent>
            </Card>
            <FulfillmentLifecycleActions
              key={fulfillmentResult.fulfillment.id}
              orderId={orderId}
              fulfillmentOrderId={fulfillmentResult.fulfillment.id}
              status={fulfillmentResult.fulfillment.status}
              canMarkShipped={permissions.canShip}
              canManage={permissions.canFulfill}
              orderAllowsShipping={orderAllowsShipping}
              t={t}
            />
          </>
        ) : fulfillmentResult.outcome === "not_found" ? (
          <Card>
            <CardHeader>
              <CardTitle>{t.fulfillmentCreateForm.title}</CardTitle>
              <p className="text-muted-foreground text-sm">
                {t.fulfillmentCreateForm.wholeOrderOnly}
              </p>
            </CardHeader>
            <CardContent>
              {order.items.length === 0 ? (
                <p className="text-muted-foreground text-sm">{t.fulfillmentCreateForm.noItems}</p>
              ) : (
                <FulfillItemsButton
                  orderId={orderId}
                  mode="unsupported"
                  lines={order.items.map((item) => ({
                    orderItemRef: item.id,
                    productRef: item.productId,
                    variantRef: item.variantRef,
                    quantity: item.quantity,
                  }))}
                  t={t}
                />
              )}
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="text-muted-foreground py-8 text-center text-sm">
              {t.orderDetail.fulfillmentUnavailable}
            </CardContent>
          </Card>
        )}
      </div>
    </AppShell>
  );
}
