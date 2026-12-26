import { isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

// Wave 3b-1a (R6, R7): the Orders page with the payment filter, through the page's own tree and the
// results component it streams — an old API that ignores the filter must never look like it applied it.
const mocks = vi.hoisted(() => ({
  readSession: vi.fn(),
  fetchOrdersPage: vi.fn(),
  fetchEnabledCarriers: vi.fn(),
  tableProps: [] as unknown[],
}));

vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    (["admin", "operator", "viewer"] as const).find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/lib/api/orders", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchOrdersPage: mocks.fetchOrdersPage,
}));
vi.mock("@/lib/api/carriers", () => ({ fetchEnabledCarriers: mocks.fetchEnabledCarriers }));
vi.mock("@/components/app-shell", () => ({ AppShell: () => null }));
vi.mock("@/components/orders/orders-toolbar", () => ({ OrdersToolbar: () => null }));
vi.mock("@/components/orders/orders-pagination", () => ({
  OrdersPagination: () => <nav aria-label="pagination" />,
}));
vi.mock("@/components/orders/orders-table", () => ({
  OrdersTable: (props: { orders: readonly { orderNumber: string }[] }) => {
    mocks.tableProps.push(props);
    return (
      <ul aria-label="orders">
        {props.orders.map((order) => (
          <li key={order.orderNumber}>{order.orderNumber}</li>
        ))}
      </ul>
    );
  },
}));
vi.mock("@/lib/platform-tools", () => ({ showPlatformTools: () => false }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { default: OrdersPage } = await import("./page");
const { OrdersResults } = await import("@/components/orders/orders-results");
const { OrdersViewTabs } = await import("@/components/orders/orders-view-tabs");
const { OrdersExportButton } = await import("@/components/orders/orders-export-dialog");

type AnyProps = Record<string, unknown>;

function findAll(node: ReactNode, type: unknown, found: ReactElement<AnyProps>[] = []) {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child as ReactNode, type, found);
    return found;
  }
  if (!isValidElement(node)) return found;
  const element = node as ReactElement<AnyProps>;
  if (element.type === type) found.push(element);
  findAll(element.props["children"] as ReactNode, type, found);
  const fallback = element.props["fallback"];
  if (fallback !== undefined) findAll(fallback as ReactNode, type, found);
  return found;
}

async function pageTree(params: Record<string, string>, role = "operator") {
  mocks.readSession.mockResolvedValue({ roles: [role] });
  return OrdersPage({ searchParams: Promise.resolve(params) });
}

function item(orderNumber: string, paymentStatus = "paid") {
  return {
    id: `00000000-0000-4000-8000-00000000000${orderNumber.slice(-1)}`,
    orderNumber,
    customerRef: "customer-1",
    status: "paid",
    currency: "EGP",
    totalMinor: 10000,
    createdAt: "2026-10-09T10:00:00.000Z",
    customerName: null,
    itemCount: 1,
    shippingMethod: null,
    paymentStatus,
    fulfillmentStatus: "unfulfilled",
  };
}

const PAGE_INFO = { hasNextPage: false, endCursor: null };
const ok = (items: unknown[], extra: Record<string, unknown> = {}) => ({
  outcome: "ok",
  items,
  pageInfo: PAGE_INFO,
  ...extra,
});

const baseProps = {
  first: 50,
  after: undefined,
  status: undefined,
  search: undefined,
  view: "open" as const,
  tags: [] as readonly string[],
  permissions: {
    canArchive: true,
    canFulfill: true,
    canShip: true,
    canCapture: true,
    canMarkCashReceived: false,
    canRefund: false,
    canEdit: false,
    canSettleRefund: false,
    canEditNote: true,
    canTag: true,
    canComment: true,
    canCancel: true,
  },
  exportContext: undefined,
  t: en,
  locale: "en" as const,
};

const body = () => within(document.body);

beforeEach(() => {
  expect.hasAssertions();
  mocks.readSession.mockReset();
  mocks.fetchOrdersPage.mockReset();
  mocks.fetchEnabledCarriers.mockReset();
  mocks.fetchEnabledCarriers.mockResolvedValue({ outcome: "ok", data: { carriers: [] } });
  mocks.tableProps.length = 0;
});

afterEach(() => cleanup());

describe("OrdersResults — a partial-refund filter against an API that may not know it (R7)", () => {
  it("old API (no marker) + active filter: an unsupported message and a Clear link, no rows, no bulk, no export", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(ok([item("1001"), item("1002")]));

    render(
      await OrdersResults({
        ...baseProps,
        search: "mona",
        status: "paid",
        tags: ["vip"],
        paymentStatus: "partially_refunded",
        exportContext: { view: "open", paymentStatus: "partially_refunded", hasFilters: true },
      }),
    );

    expect(body().getByRole("note")).toHaveTextContent(en.ordersPage.paymentFilterUnavailable);
    expect(body().getByRole("link", { name: "Clear filter" })).toHaveAttribute(
      "href",
      "/orders?view=open&q=mona&status=paid&tag=vip",
    );
    expect(body().queryByRole("list", { name: "orders" })).toBeNull();
    expect(body().queryByText("1001")).toBeNull();
    expect(body().queryByRole("navigation", { name: "pagination" })).toBeNull();
    expect(body().queryByRole("button", { name: /export/i })).toBeNull();
    expect(mocks.tableProps).toHaveLength(0);
    expect(mocks.fetchOrdersPage).toHaveBeenCalledWith(
      expect.objectContaining({ paymentStatus: "partially_refunded", view: "open" }),
    );
  });

  it("an explicit supportsPaymentStatusFilter: false is the same unsupported state", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(
      ok([item("1001")], { supportsPaymentStatusFilter: false }),
    );

    render(await OrdersResults({ ...baseProps, paymentStatus: "partially_refunded" }));

    expect(body().getByRole("note")).toHaveTextContent(en.ordersPage.paymentFilterUnavailable);
    expect(body().queryByText("1001")).toBeNull();
  });

  it("the unsupported message and link are in Arabic too", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(ok([item("1001")]));

    render(
      await OrdersResults({
        ...baseProps,
        t: ar,
        locale: "ar",
        paymentStatus: "partially_refunded",
      }),
    );

    expect(body().getByRole("note")).toHaveTextContent(ar.ordersPage.paymentFilterUnavailable);
    expect(body().getByRole("link", { name: ar.ordersPage.paymentFilterClear })).toHaveAttribute(
      "href",
      "/orders?view=open",
    );
  });

  it("the same old response with NO filter is the normal list", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(ok([item("1001"), item("1002")]));

    render(await OrdersResults(baseProps));

    expect(body().getByRole("list", { name: "orders" })).toBeInTheDocument();
    expect(body().getByText("1001")).toBeInTheDocument();
    expect(body().queryByRole("note")).toBeNull();
    const call = mocks.fetchOrdersPage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call).not.toHaveProperty("paymentStatus");
  });

  it("marker true + filter: the partial results, selection and pagination render", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(
      ok([item("1003", "partially_refunded")], { supportsPaymentStatusFilter: true }),
    );

    render(
      await OrdersResults({
        ...baseProps,
        paymentStatus: "partially_refunded",
        exportContext: { view: "open", paymentStatus: "partially_refunded", hasFilters: true },
      }),
    );

    expect(body().getByText("1003")).toBeInTheDocument();
    expect(body().queryByRole("note")).toBeNull();
    expect(body().getByRole("navigation", { name: "pagination" })).toBeInTheDocument();
    expect(mocks.tableProps[0]).toMatchObject({
      exportContext: { paymentStatus: "partially_refunded" },
    });
  });

  it("marker true + filter + no matches: the ordinary empty-filtered message", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(ok([], { supportsPaymentStatusFilter: true }));

    render(await OrdersResults({ ...baseProps, paymentStatus: "partially_refunded" }));

    expect(body().getByRole("note")).toHaveTextContent(en.ordersPage.emptyFiltered);
    expect(body().queryByRole("link", { name: "Clear filter" })).toBeNull();
  });

  it("a failed read (503 money facts) shows the existing safe error, never rows or a guessed status", async () => {
    mocks.fetchOrdersPage.mockResolvedValue({
      outcome: "error",
      message: "Admin API responded with status 503",
    });

    render(await OrdersResults({ ...baseProps, paymentStatus: "partially_refunded" }));

    expect(body().getByRole("note")).toHaveTextContent(en.ordersPage.error);
    expect(body().queryByRole("list", { name: "orders" })).toBeNull();
    expect(document.body).not.toHaveTextContent("503");
    expect(document.body).not.toHaveTextContent(en.ordersPage.paymentFilterUnavailable);
  });
});

describe("OrdersPage — what the URL's paymentStatus becomes", () => {
  it("passes a valid filter to the results and to the export context, and hides the header Export", async () => {
    const tree = await pageTree({ view: "open", paymentStatus: "partially_refunded" });

    const results = findAll(tree, OrdersResults);
    expect(results).toHaveLength(1);
    expect(results[0]?.props).toMatchObject({
      view: "open",
      paymentStatus: "partially_refunded",
      exportContext: { paymentStatus: "partially_refunded", hasFilters: true },
    });
    expect(findAll(tree, OrdersExportButton)).toHaveLength(0);
  });

  it("without a filter the header Export stays and the results get none", async () => {
    const tree = await pageTree({ view: "open" });

    expect(findAll(tree, OrdersExportButton)).toHaveLength(1);
    expect(findAll(tree, OrdersResults)[0]?.props["paymentStatus"]).toBeUndefined();
    expect(
      (findAll(tree, OrdersResults)[0]?.props["exportContext"] as AnyProps)["paymentStatus"],
    ).toBeUndefined();
  });

  it.each([["refunded"], ["PARTIALLY_REFUNDED"], [""], ["<script>"]])(
    "an unsupported value (%j) is ignored: never forwarded, the export stays",
    async (value) => {
      const tree = await pageTree({ paymentStatus: value });

      expect(findAll(tree, OrdersResults)[0]?.props["paymentStatus"]).toBeUndefined();
      expect(findAll(tree, OrdersExportButton)).toHaveLength(1);
    },
  );

  it("Unpaid owns pending: the retained parameter is NOT applied there, but the other tabs keep it", async () => {
    const tree = await pageTree({ view: "unpaid", paymentStatus: "partially_refunded" });

    expect(findAll(tree, OrdersResults)[0]?.props["paymentStatus"]).toBeUndefined();
    expect(findAll(tree, OrdersExportButton)).toHaveLength(1);

    const tabs = findAll(tree, OrdersViewTabs)[0];
    expect(tabs?.props["paymentStatus"]).toBe("partially_refunded");
    render(<OrdersViewTabs {...(tabs?.props as ComponentProps<typeof OrdersViewTabs>)} />);
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute(
      "href",
      "/orders?view=open&paymentStatus=partially_refunded",
    );
  });

  it("Unpaid with the retained parameter and an old API renders the normal rows, not the unsupported state", async () => {
    mocks.fetchOrdersPage.mockResolvedValue(ok([item("1001")]));
    const tree = await pageTree({ view: "unpaid", paymentStatus: "partially_refunded" });
    const props = findAll(tree, OrdersResults)[0]?.props as ComponentProps<typeof OrdersResults>;

    render(await OrdersResults(props));

    expect(body().getByText("1001")).toBeInTheDocument();
    expect(body().queryByRole("note")).toBeNull();
    const call = mocks.fetchOrdersPage.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call).not.toHaveProperty("paymentStatus");
  });

  it("a viewer has no export UI with or without the filter", async () => {
    for (const params of [{}, { paymentStatus: "partially_refunded" }] as Record<
      string,
      string
    >[]) {
      const tree = await pageTree(params, "viewer");
      expect(findAll(tree, OrdersExportButton)).toHaveLength(0);
      expect(findAll(tree, OrdersResults)[0]?.props["exportContext"]).toBeUndefined();
    }
  });

  it("clearing the filter restores the header Export and the whole export context", async () => {
    const tree = await pageTree({ view: "open", q: "mona" });

    expect(findAll(tree, OrdersExportButton)).toHaveLength(1);
    expect(findAll(tree, OrdersResults)[0]?.props["exportContext"]).toEqual({
      view: "open",
      q: "mona",
      hasFilters: true,
    });
  });
});
