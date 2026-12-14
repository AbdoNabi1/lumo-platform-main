import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Wave 3b-1b: the order page offers the "Mark as shipped" card only to staff who may ship (operator, admin)
// and only while the order can still be shipped. Everything else on the page is stubbed: this file is about
// that one gate.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  readSession: vi.fn(),
}));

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
vi.mock("@/components/orders/order-mark-shipped-card", () => ({
  OrderMarkShippedCard: ({
    orderId,
    orderAllowsShipping,
  }: {
    orderId: string;
    orderAllowsShipping: boolean;
  }) => (
    <div data-testid="mark-shipped-card" data-allows={String(orderAllowsShipping)}>
      {orderId}
    </div>
  ),
}));
vi.mock("@/components/orders/order-fulfilment-section", () => ({
  OrderFulfilmentSection: (props: {
    orderId: string;
    canShip: boolean;
    orderAllowsShipping: boolean;
  }) => (
    <div
      data-testid="fulfilment-section"
      data-can-ship={String(props.canShip)}
      data-allows={String(props.orderAllowsShipping)}
    >
      {props.orderId}
    </div>
  ),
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
vi.mock("@/components/orders/order-items-card", () => ({ OrderItemsCard: () => null }));
vi.mock("@/components/orders/order-notes-card", () => ({ OrderNotesCard: () => null }));
vi.mock("@/components/orders/order-payment-card", () => ({
  OrderPaymentCard: () => null,
  OrderPaymentCardSkeleton: () => null,
}));
vi.mock("@/components/orders/order-tags-card", () => ({ OrderTagsCard: () => null }));
vi.mock("@/components/orders/order-timeline", () => ({ OrderTimeline: () => null }));
const { default: OrderDetailPage } = await import("./page");

const ID = "00000000-0000-4000-8000-000000000001";
const order = (over: Record<string, unknown> = {}) => ({
  id: ID,
  orderNumber: 7,
  status: "placed",
  paymentStatus: "pending",
  fulfillmentStatus: "unfulfilled",
  items: [],
  history: [],
  shippingAddress: null,
  billingAddress: null,
  ...over,
});
const show = async () =>
  render(await OrderDetailPage({ params: Promise.resolve({ orderId: ID }) }));

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchOrder.mockReset();
  mocks.readSession.mockReset();
});
afterEach(cleanup);

describe("OrderDetailPage — the Mark as shipped card gate", () => {
  it.each(["operator", "admin"])("a live order shows the card to a %s", async (role) => {
    mocks.readSession.mockResolvedValue({ roles: [role] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order() });
    await show();
    expect(screen.getByTestId("mark-shipped-card")).toHaveTextContent(ID);
  });

  it("a viewer never gets it, whatever the order looks like", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order() });
    await show();
    expect(screen.queryByTestId("mark-shipped-card")).toBeNull();
  });

  it("no session (or an unknown role) gets none either", async () => {
    mocks.readSession.mockResolvedValue(null);
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order() });
    await show();
    expect(screen.queryByTestId("mark-shipped-card")).toBeNull();
  });

  it.each([
    ["cancelled", "paid"],
    ["closed", "paid"],
    ["refunded", "refunded"],
    ["paid", "refunded"],
  ])("an order that is %s / payment %s has nothing left to ship", async (status, paymentStatus) => {
    mocks.readSession.mockResolvedValue({ roles: ["operator"] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order({ status, paymentStatus }) });
    await show();
    // The owner stays mounted (an open / refused / recorded hand-off must survive this very re-read);
    // the order only tells it that a NEW hand-off may not start.
    expect(screen.getByTestId("mark-shipped-card")).toHaveAttribute("data-allows", "false");
  });

  it("a live order tells the owner a new hand-off may start", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["operator"] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order() });
    await show();
    expect(screen.getByTestId("mark-shipped-card")).toHaveAttribute("data-allows", "true");
  });

  it("a viewer on a cancelled order still never gets the owner (permission stays on the server)", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: order({ status: "cancelled" }),
    });
    await show();
    expect(screen.queryByTestId("mark-shipped-card")).toBeNull();
  });
});

describe("OrderDetailPage — which fulfilment host the server's capability picks (wave 3b-1b-2)", () => {
  const facts = {
    status: "unfulfilled",
    exact: true,
    totals: { orderedUnits: 1 },
    lines: [],
    warnings: [],
    canCreate: { allowed: true, reason: null },
    canUseWholeOrderCarrier: { allowed: true, reason: null, targetFulfillmentId: null },
  };

  it.each([true, false])(
    "with the capability present (flag %s) the per-fulfilment cards replace the single newest-only card",
    async (flag) => {
      mocks.readSession.mockResolvedValue({ roles: ["operator"] });
      mocks.fetchOrder.mockResolvedValue({
        outcome: "ok",
        order: order({ supportsPartialFulfillment: flag, fulfillment: facts }),
      });
      await show();
      expect(screen.getByTestId("fulfilment-section")).toHaveAttribute("data-can-ship", "true");
      expect(screen.queryByTestId("mark-shipped-card")).toBeNull();
    },
  );

  it("an older API (no capability) keeps today's single card and renders no per-fulfilment cards", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["operator"] });
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: order() });
    await show();
    expect(screen.getByTestId("mark-shipped-card")).toBeInTheDocument();
    expect(screen.queryByTestId("fulfilment-section")).toBeNull();
  });

  it("a viewer still sees the cards (reading is not shipping) but with no ship permission; a cancelled order allows no NEW hand-off", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: order({ supportsPartialFulfillment: true, fulfillment: facts, status: "cancelled" }),
    });
    await show();
    const section = screen.getByTestId("fulfilment-section");
    expect(section).toHaveAttribute("data-can-ship", "false");
    expect(section).toHaveAttribute("data-allows", "false");
  });
});
