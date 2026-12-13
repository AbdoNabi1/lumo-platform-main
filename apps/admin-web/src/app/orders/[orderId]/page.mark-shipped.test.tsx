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
  OrderMarkShippedCard: ({ orderId }: { orderId: string }) => (
    <div data-testid="mark-shipped-card">{orderId}</div>
  ),
}));
for (const [path, names] of [
  ["order-advanced-section", ["OrderAdvancedSection"]],
  ["order-addresses-card", ["OrderBillingAddressCard", "OrderShippingAddressCard"]],
  ["order-customer-card", ["OrderCustomerCard", "OrderCustomerCardSkeleton"]],
  ["order-carrier-card", ["OrderCarrierCard"]],
  ["order-header", ["OrderHeader"]],
  ["order-items-card", ["OrderItemsCard"]],
  ["order-notes-card", ["OrderNotesCard"]],
  ["order-payment-card", ["OrderPaymentCard", "OrderPaymentCardSkeleton"]],
  ["order-tags-card", ["OrderTagsCard"]],
  ["order-timeline", ["OrderTimeline"]],
] as const) {
  vi.mock(`@/components/orders/${path}`, () =>
    Object.fromEntries(names.map((name) => [name, () => null])),
  );
}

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
    expect(screen.queryByTestId("mark-shipped-card")).toBeNull();
  });
});
