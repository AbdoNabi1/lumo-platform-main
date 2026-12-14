import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { FulfilmentItemsList } from "@/components/orders/fulfilment-items-list";
import { FulfillmentLifecycleActions } from "@/components/orders/fulfillment-lifecycle-actions";
import { FulfillmentSummary } from "@/components/orders/order-fulfillment-card";
import { OrderStatePanel } from "@/components/orders/order-state-panel";
import { fetchFulfillmentById } from "@/lib/api/fulfillment";
import { fetchOrder } from "@/lib/api/orders";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { orderAllowsManualShipping } from "@/lib/orders/order-shippable";
import { orderActionPermissionsFor } from "@/lib/orders/order-views";

interface FulfillmentPageProps {
  readonly params: Promise<{ readonly orderId: string; readonly fulfillmentId: string }>;
}

/**
 * One fulfilment of an order (wave 3b-1b-2, R7), keyed by the fulfilment's own id. The parent route's order id
 * never authorizes another fulfilment: the fulfilment is read BY ID and its `orderRef` must equal the route's
 * `orderId` before ANY control renders — a mismatch (or a missing / foreign id) is the not-found panel with no
 * controls. A forbidden read or a failed read is its own explicit panel, never an empty page.
 *
 * Mark as shipped, reserve, advance and webhook all live in `FulfillmentLifecycleActions`, whose dialog owner is
 * keyed by this fulfilment's id and keeps its draft / refusal / focus across the page's re-reads.
 */
export default async function OrderFulfillmentDetailPage({ params }: FulfillmentPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId, fulfillmentId } = await params;

  const panel = (icon: "lock" | "missing" | "error", message: string) => (
    <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
      <OrderStatePanel
        icon={
          icon === "lock" ? (
            <LockIcon aria-hidden="true" className="size-5" />
          ) : icon === "missing" ? (
            <SearchXIcon aria-hidden="true" className="size-5" />
          ) : (
            <AlertTriangleIcon aria-hidden="true" className="size-5" />
          )
        }
        message={message}
        backLabel={t.orderDetail.back}
        backHref={icon === "missing" ? `/orders/${orderId}` : "/orders"}
      />
    </AppShell>
  );

  const orderResult = await fetchOrder(orderId);
  if (orderResult.outcome === "unauthorized") return panel("lock", t.orderDetail.unauthorized);
  if (orderResult.outcome === "not_found") return panel("missing", t.orderDetail.notFound);
  if (orderResult.outcome === "error") return panel("error", t.orderDetail.error);

  const order = orderResult.order;
  const result = await fetchFulfillmentById(fulfillmentId);
  if (result.outcome === "unauthorized") return panel("lock", t.fulfillmentScreen.forbidden);
  if (result.outcome === "error") return panel("error", t.orderDetail.fulfillmentUnavailable);
  // A fulfilment of another order (or none at all) is "not found": the route's order id is not a credential.
  if (result.outcome === "not_found" || result.fulfillment.orderRef !== orderId) {
    return panel("missing", t.fulfillmentScreen.notFound);
  }
  const fulfillment = result.fulfillment;

  // "Mark as shipped" is `fulfillment:ship` (operator, admin): a viewer sees no such control. An order that is
  // over or fully refunded gates only a NEW hand-off, never the owner of one already open or recorded.
  const permissions = orderActionPermissionsFor(highestRole((await readSession())?.roles ?? []));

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

        <Card>
          <CardHeader>
            <CardTitle>{t.orderDetail.fulfillment}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <FulfillmentSummary fulfillment={fulfillment} t={t} locale={locale} />
            <div>
              <p className="text-muted-foreground mb-1 text-xs font-medium">
                {t.fulfillmentCard.itemsTitle}
              </p>
              <FulfilmentItemsList items={fulfillment.items} lines={order.items} t={t} />
            </div>
          </CardContent>
        </Card>
        <FulfillmentLifecycleActions
          key={fulfillment.id}
          orderId={orderId}
          fulfillmentOrderId={fulfillment.id}
          status={fulfillment.status}
          canMarkShipped={permissions.canShip}
          canManage={permissions.canFulfill}
          orderAllowsShipping={orderAllowsManualShipping(order)}
          t={t}
        />
      </div>
    </AppShell>
  );
}
