import { Suspense, type ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

// Wave 3b-4a: the order page offers "Edit" by the session's role, never by the API's answer alone.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  highestRole: vi.fn(),
  header: vi.fn(),
}));

vi.mock("@/lib/api/orders", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchOrder: mocks.fetchOrder,
}));
vi.mock("@/lib/api/store-settings", () => ({
  storeSettingsOrDefaults: async () => ({ timezone: "Asia/Riyadh" }),
}));
vi.mock("@/lib/auth/session", () => ({
  readSession: async () => ({ roles: [] }),
  highestRole: mocks.highestRole,
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/orders/order-header", () => ({
  OrderHeader: (props: { readonly mayEdit?: boolean }) => {
    mocks.header(props.mayEdit);
    return <Suspense>header</Suspense>;
  },
}));
// The rest of the page reads other services; only the header is under test.
vi.mock("@/components/orders/order-cancellation-card", () => ({
  OrderCancellationCard: () => null,
}));
vi.mock("@/components/orders/unconfirmed-refund-slot", () => ({
  UnconfirmedRefundSlot: () => null,
}));
vi.mock("@/components/orders/order-items-card", () => ({ OrderItemsCard: () => null }));
vi.mock("@/components/orders/order-fulfilment-section", () => ({
  OrderFulfilmentSection: () => null,
}));
vi.mock("@/components/orders/order-mark-shipped-card", () => ({
  OrderMarkShippedCard: () => null,
}));
vi.mock("@/components/orders/order-payment-card", () => ({
  OrderPaymentCard: () => null,
  OrderPaymentCardSkeleton: () => null,
}));
vi.mock("@/components/orders/order-timeline", () => ({ OrderTimeline: () => null }));
vi.mock("@/components/orders/order-advanced-section", () => ({
  OrderAdvancedSection: () => null,
}));
vi.mock("@/components/orders/order-notes-card", () => ({ OrderNotesCard: () => null }));
vi.mock("@/components/orders/order-customer-card", () => ({
  OrderCustomerCard: () => null,
  OrderCustomerCardSkeleton: () => null,
}));
vi.mock("@/components/orders/order-addresses-card", () => ({
  OrderShippingAddressCard: () => null,
  OrderBillingAddressCard: () => null,
}));
vi.mock("@/components/orders/order-tags-card", () => ({ OrderTagsCard: () => null }));
vi.mock("@/lib/api/carrier-shipments", () => ({
  fetchOrderCarrierShipment: async () => ({ outcome: "error" }),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { default: OrderDetailPage } = await import("./page");

const ID = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  expect.hasAssertions();
  mocks.header.mockReset();
  mocks.fetchOrder.mockResolvedValue({
    outcome: "ok",
    order: { id: ID, items: [], history: [], currency: "EGP", totalMinor: 0, status: "placed" },
  });
});

describe("the order page's Edit entry", () => {
  it.each([
    ["admin", true],
    ["operator", true],
    ["viewer", false],
  ])("%s: mayEdit is %s", async (role, expected) => {
    mocks.highestRole.mockReturnValue(role);
    render(await OrderDetailPage({ params: Promise.resolve({ orderId: ID }) }));
    expect(screen.getByText("header")).toBeInTheDocument();
    expect(mocks.header).toHaveBeenLastCalledWith(expected);
    expect(document.body).not.toHaveTextContent(en.orderDetail.error);
  });
});
