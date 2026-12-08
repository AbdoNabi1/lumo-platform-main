import type { ReactNode } from "react";
import Link from "next/link";
import {
  AlertTriangleIcon,
  FilterXIcon,
  LockIcon,
  PackageSearchIcon,
  SearchXIcon,
} from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { fetchEnabledCarriers } from "@/lib/api/carriers";
import { fetchOrdersPage, type OrderView } from "@/lib/api/orders";
import type { Locale } from "@/lib/i18n";
import { ordersViewHref, type OrderActionPermissions } from "@/lib/orders/order-views";
import type { OrderPaymentStatusFilter } from "@/lib/orders/payment-filter";
import type { Dictionary } from "@/messages/en";
import type { OrdersExportContext } from "./orders-export-dialog";
import { OrdersPagination } from "./orders-pagination";
import { OrdersSelectionProvider } from "./orders-selection";
import { OrdersTable } from "./orders-table";

/**
 * The Orders list's results (a server component, streamed inside the page's `<Suspense>`).
 *
 * Wave 3b-1a (R7): when a payment filter is APPLIED (the page passes `paymentStatus` only on a view that
 * honours it — never on Unpaid, which owns pending), rows, selection and export render ONLY when the
 * response says `supportsPaymentStatusFilter: true`. An older API silently drops the parameter and
 * answers with unrelated rows, which would look like matches; that case shows an explicit
 * unsupported state with a link that clears the filter instead.
 */
export async function OrdersResults({
  first,
  after,
  status,
  search,
  view,
  tags,
  paymentStatus,
  permissions,
  exportContext,
  t,
  locale,
}: {
  readonly first: number;
  readonly after: string | undefined;
  readonly status: string | undefined;
  readonly search: string | undefined;
  readonly view: OrderView;
  readonly tags: readonly string[];
  readonly paymentStatus?: OrderPaymentStatusFilter | undefined;
  readonly permissions: OrderActionPermissions;
  readonly exportContext: OrdersExportContext | undefined;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const hasFilters =
    Boolean(search) ||
    Boolean(status) ||
    tags.length > 0 ||
    paymentStatus !== undefined ||
    view !== "all";
  const [result, carriersResult] = await Promise.all([
    fetchOrdersPage({
      first,
      after,
      status,
      search,
      view,
      tags,
      ...(paymentStatus === undefined ? {} : { paymentStatus }),
    }),
    fetchEnabledCarriers(),
  ]);
  const carriers = carriersResult.outcome === "ok" ? carriersResult.data.carriers : [];

  if (result.outcome === "unauthorized") {
    return (
      <StatePanel
        icon={<LockIcon aria-hidden="true" className="size-5" />}
        message={t.ordersPage.unauthorized}
      />
    );
  }
  if (result.outcome === "error") {
    return (
      <StatePanel
        icon={<AlertTriangleIcon aria-hidden="true" className="size-5" />}
        message={t.ordersPage.error}
      />
    );
  }
  if (paymentStatus !== undefined && result.supportsPaymentStatusFilter !== true) {
    return (
      <StatePanel
        icon={<FilterXIcon aria-hidden="true" className="size-5" />}
        message={t.ordersPage.paymentFilterUnavailable}
        action={
          <Button variant="outline" asChild>
            <Link href={ordersViewHref(view, { q: search, status, tags })}>
              {t.ordersPage.paymentFilterClear}
            </Link>
          </Button>
        }
      />
    );
  }
  if (result.items.length === 0) {
    return (
      <StatePanel
        icon={
          hasFilters ? (
            <SearchXIcon aria-hidden="true" className="size-5" />
          ) : (
            <PackageSearchIcon aria-hidden="true" className="size-5" />
          )
        }
        message={hasFilters ? t.ordersPage.emptyFiltered : t.ordersPage.empty}
      />
    );
  }

  return (
    <OrdersSelectionProvider>
      <Card>
        <CardContent className="p-0 sm:p-0">
          <OrdersTable
            orders={result.items}
            t={t}
            locale={locale}
            permissions={permissions}
            exportContext={exportContext}
            carriers={carriers}
          />
        </CardContent>
        <div className="border-border flex items-center justify-between border-t px-4 py-3 sm:px-5">
          <OrdersPagination
            hasNextPage={result.pageInfo.hasNextPage}
            endCursor={result.pageInfo.endCursor}
            t={t}
          />
        </div>
      </Card>
    </OrdersSelectionProvider>
  );
}

function StatePanel({
  icon,
  message,
  action,
}: {
  readonly icon: ReactNode;
  readonly message: string;
  readonly action?: ReactNode;
}) {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-16 text-center text-base sm:px-5">
        {icon}
        <p role="note">{message}</p>
        {action}
      </CardContent>
    </Card>
  );
}
