import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newApiOrder, oldApiOrder } from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";

// Wave 3b-1b-2 fix round 1 (T3-5): the REAL items card on the REAL order page — creation controls follow the
// server-derived `fulfillment:create` permission (operator, admin), never the order alone. Everything else on the
// page is stubbed; unlike the mark-shipped page test the items card is NOT.
const mocks = vi.hoisted(() => ({ fetchOrder: vi.fn(), readSession: vi.fn() }));

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({ createFulfillmentAction: vi.fn() }));
vi.mock("@/lib/api/orders", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchOrder: mocks.fetchOrder,
}));
vi.mock("@/lib/api/store-settings", () => ({
  storeSettingsOrDefaults: async () => ({ timezone: "Asia/Riyadh" }),
}));
vi.mock("@/lib/api/carrier-shipments", () => ({
  fetchOrderCarrierShipment: async () => ({ outcome: "error", message: "off" }),
}));
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: (roles: readonly string[]) =>
    ["admin", "operator", "viewer"].find((role) => roles.includes(role)),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));
vi.mock("@/components/orders/order-mark-shipped-card", () => ({
  OrderMarkShippedCard: () => null,
}));
vi.mock("@/components/orders/order-fulfilment-section", () => ({
  OrderFulfilmentSection: () => null,
}));
vi.mock("@/components/orders/order-advanced-section", () => ({ OrderAdvancedSection: () => null }));
vi.mock("@/components/orders/order-addresses-card", () => ({
  OrderBillingAddressCard: () => null,
  OrderShippingAddressCard: () => null,
}));
vi.mock("@/components/orders/order-customer-card", () => ({
  OrderCustomerCard: () => null,
  OrderCustomerCardSkeleton: () => null,
}));
vi.mock("@/components/orders/order-carrier-card", () => ({ OrderCarrierCard: () => null }));
vi.mock("@/components/orders/order-header", () => ({ OrderHeader: () => null }));
vi.mock("@/components/orders/order-notes-card", () => ({ OrderNotesCard: () => null }));
vi.mock("@/components/orders/order-payment-card", () => ({
  OrderPaymentCard: () => null,
  OrderPaymentCardSkeleton: () => null,
}));
vi.mock("@/components/orders/order-tags-card", () => ({ OrderTagsCard: () => null }));
vi.mock("@/components/orders/order-timeline", () => ({ OrderTimeline: () => null }));
const { default: OrderDetailPage } = await import("./page");

const show = async () =>
  render(await OrderDetailPage({ params: Promise.resolve({ orderId: "order-1" }) }));
// "Fulfill items" is both the quantity form's opener and the whole-order button's label: one query covers both.
const fulfillControls = () => screen.queryAllByRole("button", { name: en.orderPage.fulfillItems });

const orders = {
  partial: () => newApiOrder({ partial: true }),
  wholeOnly: () => newApiOrder({ partial: false }),
  legacy: () => oldApiOrder(),
};

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchOrder.mockReset();
  mocks.readSession.mockReset();
});
afterEach(cleanup);

describe.each(Object.entries(orders))("order page — %s host creation controls", (_name, make) => {
  it.each(["operator", "admin"])("a %s sees the create control", async (role) => {
    mocks.readSession.mockResolvedValue({ roles: [role] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: make() });
    await show();
    expect(fulfillControls()).toHaveLength(1);
  });

  it.each([[["viewer"]], [[]], [undefined]])(
    "a viewer / unknown role (%j) sees NO create control",
    async (roles) => {
      mocks.readSession.mockResolvedValue(roles === undefined ? null : { roles });
      mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: make() });
      await show();
      expect(fulfillControls()).toHaveLength(0);
      // the order's own facts are still readable
      expect(screen.getAllByText("Product a").length).toBeGreaterThan(0);
    },
  );
});
