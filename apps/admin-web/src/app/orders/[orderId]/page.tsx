import type { ReactNode } from "react";
import { Suspense } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { OrderAdvancedSection } from "@/components/orders/order-advanced-section";
import {
  OrderBillingAddressCard,
  OrderShippingAddressCard,
} from "@/components/orders/order-addresses-card";
import {
  OrderCustomerCard,
  OrderCustomerCardSkeleton,
} from "@/components/orders/order-customer-card";
import { OrderCancellationCard } from "@/components/orders/order-cancellation-card";
import { OrderCarrierCard } from "@/components/orders/order-carrier-card";
import { OrderHeader } from "@/components/orders/order-header";
import { OrderItemsCard } from "@/components/orders/order-items-card";
import { OrderFulfilmentSection } from "@/components/orders/order-fulfilment-section";
import { OrderMarkShippedCard } from "@/components/orders/order-mark-shipped-card";
import { OrderNotesCard } from "@/components/orders/order-notes-card";
import { OrderPaymentCard, OrderPaymentCardSkeleton } from "@/components/orders/order-payment-card";
import { OrderTagsCard } from "@/components/orders/order-tags-card";
import { OrderTimeline } from "@/components/orders/order-timeline";
import { UnconfirmedRefundSlot } from "@/components/orders/unconfirmed-refund-slot";
import { fetchOrderCarrierShipment } from "@/lib/api/carrier-shipments";
import { fetchOrder, type OrderDetailDto } from "@/lib/api/orders";
import { storeSettingsOrDefaults } from "@/lib/api/store-settings";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE, type Locale } from "@/lib/i18n";
import { orderAllowsManualShipping } from "@/lib/orders/order-shippable";
import { partialMode } from "@/lib/orders/partial-mode";
import { orderActionPermissionsFor } from "@/lib/orders/order-views";
import type { Dictionary } from "@/messages/en";

/** Shipping with a carrier can take up to 30 s (Ruling 36). */
export const maxDuration = 90;

interface OrderDetailPageProps {
  readonly params: Promise<{ readonly orderId: string }>;
}

/**
 * The Order Detail screen, laid out like Shopify's (Plan 3B). Resolves the real
 * `GET /orders/:orderId` endpoint, which already carries the derived payment and fulfillment
 * statuses, so the header and the fulfillment card render with the order itself. Customer and payment
 * lookups (separate bounded contexts, Identity and Payments) each get their own `<Suspense>`
 * boundary so a slow/failed cross-context read never blocks the order — same streaming discipline as
 * the Dashboard.
 *
 * Main column: the fulfillment card, the payment card, the timeline, and — collapsed — the Advanced
 * section with the lifecycle controls this page used to lead with. Sidebar: Notes, the customer,
 * the shipping address (copy + map), the billing address, then Tags (Shopify's order).
 */
export default async function OrderDetailPage({ params }: OrderDetailPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { orderId } = await params;

  const [result, settings] = await Promise.all([fetchOrder(orderId), storeSettingsOrDefaults()]);

  if (result.outcome === "unauthorized") {
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <StatePanel
          icon={<LockIcon aria-hidden="true" className="size-5" />}
          message={t.orderDetail.unauthorized}
          backLabel={t.orderDetail.back}
        />
      </AppShell>
    );
  }
  if (result.outcome === "not_found") {
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <StatePanel
          icon={<SearchXIcon aria-hidden="true" className="size-5" />}
          message={t.orderDetail.notFound}
          backLabel={t.orderDetail.back}
        />
      </AppShell>
    );
  }
  if (result.outcome === "error") {
    return (
      <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
        <StatePanel
          icon={<AlertTriangleIcon aria-hidden="true" className="size-5" />}
          message={t.orderDetail.error}
          // the re-read after a lost refund can land here, without the button that said it was lost
          note={t.returnScreen.refundUnread}
          backLabel={t.orderDetail.back}
        />
      </AppShell>
    );
  }

  const order = result.order;
  // Archive, note and tag controls are operator/admin: a viewer sees none the API would refuse.
  const session = await readSession();
  const permissions = orderActionPermissionsFor(highestRole(session?.roles ?? []));
  const identity = {
    tenantId: session?.tenantId ?? null,
    principalId: session?.principalId ?? null,
  };

  return (
    <AppShell t={t} locale={locale} activeNavId="orders" user={user}>
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
        <OrderHeader
          order={order}
          t={t}
          locale={locale}
          canArchive={permissions.canArchive}
          mayRefund={permissions.canRefund}
          mayCancel={permissions.canCancel}
          mayEdit={permissions.canEdit}
          identity={identity}
        />

        <div className="grid gap-6 xl:grid-cols-3 [&>*]:min-w-0">
          <div className="flex flex-col gap-6 xl:col-span-2">
            <OrderCancellationCard
              order={order}
              t={t}
              locale={locale}
              timeZone={settings.timezone}
              mayRefund={permissions.canRefund}
            />
            <UnconfirmedRefundSlot
              orderId={order.id}
              paymentIntentId={order.paymentRef}
              refund={order.unconfirmedRefund}
              refundedMinor={order.refundedMinor}
              canSettle={permissions.canSettleRefund}
              identity={identity}
              locale={locale}
              timeZone={settings.timezone}
              t={t}
            />
            <OrderItemsCard
              order={order}
              t={t}
              locale={locale}
              canFulfill={permissions.canFulfill}
            />

            {partialMode(order) === "unsupported" ? (
              /* An older API: today's "Ship it yourself" card for its one (newest) fulfilment, exactly as
                 before. Mounted for everyone who may ship, whatever the order looks like NOW: an order the
                 re-read shows cancelled/refunded only gates a NEW hand-off, not the dialog owner. */
              permissions.canShip && (
                <Suspense fallback={null}>
                  <OrderMarkShippedCard
                    orderId={order.id}
                    orderAllowsShipping={orderAllowsManualShipping(order)}
                    t={t}
                  />
                </Suspense>
              )
            ) : (
              /* Wave 3b-1b-2: one card per fulfilment (failed and cancelled history included), each with
                 its own "Mark as shipped" owner keyed by the fulfilment's id. */
              <Suspense fallback={null}>
                <OrderFulfilmentSection
                  orderId={order.id}
                  lines={order.items}
                  canShip={permissions.canShip}
                  orderAllowsShipping={orderAllowsManualShipping(order)}
                  t={t}
                  locale={locale}
                />
              </Suspense>
            )}

            <Suspense fallback={null}>
              <OrderCarrierSection order={order} t={t} locale={locale} />
            </Suspense>

            <Suspense fallback={<OrderPaymentCardSkeleton t={t} />}>
              <OrderPaymentCard
                order={order}
                t={t}
                locale={locale}
                canMarkCashReceived={permissions.canMarkCashReceived}
                timeZone={settings.timezone}
              />
            </Suspense>

            <OrderTimeline
              history={order.history}
              totalMinor={order.totalMinor}
              currency={order.currency}
              paymentProvider={order.paymentProvider}
              t={t}
              locale={locale}
              entries={order.timelineEntries ?? []}
              timeZone={settings.timezone}
              orderId={order.id}
              canComment={permissions.canComment}
              refunds={order.refunds ?? []}
              items={order.items}
              edits={order.edits}
            />

            <OrderAdvancedSection
              order={order}
              t={t}
              locale={locale}
              identity={identity}
              mayRefund={permissions.canRefund}
            />
          </div>

          <div className="flex flex-col gap-6">
            <OrderNotesCard
              orderId={order.id}
              note={order.note ?? null}
              canEdit={permissions.canEditNote}
              locale={locale}
              t={t}
            />

            <Suspense fallback={<OrderCustomerCardSkeleton t={t} />}>
              <OrderCustomerCard order={order} t={t} />
            </Suspense>

            <OrderShippingAddressCard address={order.shippingAddress} t={t} locale={locale} />

            <OrderBillingAddressCard
              shippingAddress={order.shippingAddress}
              billingAddress={order.billingAddress}
              t={t}
              locale={locale}
            />

            <OrderTagsCard
              orderId={order.id}
              tags={order.tags ?? []}
              canTag={permissions.canTag}
              t={t}
            />
          </div>
        </div>
      </div>
    </AppShell>
  );
}

/** The carrier card; a failed read hides it rather than breaking the order page. */
async function OrderCarrierSection({
  order,
  t,
  locale,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchOrderCarrierShipment(order.id);
  if (result.outcome !== "ok") return null;
  return (
    <OrderCarrierCard
      orderId={order.id}
      fulfillmentStatus={order.fulfillmentStatus}
      view={result.data}
      t={t}
      locale={locale}
    />
  );
}

function StatePanel({
  icon,
  message,
  note,
  backLabel,
}: {
  readonly icon: ReactNode;
  readonly message: string;
  readonly note?: string;
  readonly backLabel: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-12">
      <Card>
        <CardContent className="text-muted-foreground flex flex-col items-center gap-4 px-4 py-12 text-center sm:px-5">
          {icon}
          <p role="note">{message}</p>
          {note !== undefined && <p>{note}</p>}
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
