import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fulfillmentDto,
  newApiOrder,
  oldApiOrder,
  untouchedFacts,
} from "@/lib/fulfillment/test-fixtures";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

// Wave 3b-1b-2 (review-2 #5): shipment DISPLAY vs permission to START. Real page, mocked reads + children.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  fetchFulfillmentByOrder: vi.fn(),
  load: vi.fn(),
  shipmentByFulfillment: vi.fn(),
}));

vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/fulfillment", () => ({
  fetchFulfillmentByOrder: mocks.fetchFulfillmentByOrder,
}));
vi.mock("@/lib/api/shipping", () => ({ fetchShipmentByFulfillment: mocks.shipmentByFulfillment }));
vi.mock("@/lib/fulfillment/shipment-surface", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadShipmentsOfOrder: mocks.load,
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
const cookie = vi.hoisted(() => ({ locale: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (cookie.locale === undefined ? undefined : { value: cookie.locale }),
  }),
}));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/components/orders/order-shipping-card", () => ({
  ShipmentSummary: (props: { shipment: { trackingNumber: string } }) => (
    <p data-testid="summary">{props.shipment.trackingNumber}</p>
  ),
}));
vi.mock("@/components/orders/shipment-create-form", () => ({
  ShipmentCreateForm: (props: { fulfillmentOrderId: string }) => (
    <div data-testid="create-form" data-fulfillment={props.fulfillmentOrderId} />
  ),
}));
vi.mock("@/components/orders/shipment-lifecycle-actions", () => ({
  ShipmentLifecycleActions: (props: { shipmentId: string }) => (
    <div data-testid="lifecycle" data-shipment={props.shipmentId} />
  ),
}));

const { default: Page } = await import("./page");
const show = async () => render(await Page({ params: Promise.resolve({ orderId: "order-1" }) }));
const shipmentOf = (id: string, tracking: string) => ({
  outcome: "ok" as const,
  shipment: { id, status: "label_created", trackingNumber: tracking },
});
const target = (allowed: boolean, id: string | null, reason: string | null = null) =>
  untouchedFacts({ canUseWholeOrderCarrier: { allowed, reason, targetFulfillmentId: id } });

beforeEach(() => {
  expect.hasAssertions();
  cookie.locale = undefined;
  for (const mock of Object.values(mocks)) mock.mockReset();
});
afterEach(cleanup);

describe("shipment page — new API", () => {
  it("shows and manages EVERY fulfilment's shipment, even when the order can't start another", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({
        partial: true,
        facts: target(false, null, "CARRIER_PARTIAL_UNSUPPORTED"),
      }),
    });
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        { fulfillment: fulfillmentDto({ id: "ful-1" }), shipment: shipmentOf("s1", "TRK-1") },
        { fulfillment: fulfillmentDto({ id: "ful-2" }), shipment: shipmentOf("s2", "TRK-2") },
      ],
    });
    await show();

    expect(screen.getAllByTestId("summary").map((node) => node.textContent)).toEqual([
      "TRK-1",
      "TRK-2",
    ]);
    expect(
      screen.getAllByTestId("lifecycle").map((node) => node.getAttribute("data-shipment")),
    ).toEqual(["s1", "s2"]);
    expect(screen.queryByTestId("create-form")).toBeNull();
    expect(mocks.fetchFulfillmentByOrder).not.toHaveBeenCalled();
  });

  it("offers the generic create form ONLY on the exact whole-order target, never on the newest or an explicit other", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({ partial: false, facts: target(true, "ful-1") }),
    });
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        { fulfillment: fulfillmentDto({ id: "ful-1" }), shipment: { outcome: "not_found" } },
        { fulfillment: fulfillmentDto({ id: "ful-2" }), shipment: { outcome: "not_found" } },
      ],
    });
    await show();

    const forms = screen.getAllByTestId("create-form");
    expect(forms.map((node) => node.getAttribute("data-fulfillment"))).toEqual(["ful-1"]);
  });

  it("no startable target and no shipment: the server's refusal is explained in words, with no form", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({ partial: true, facts: target(false, null, "ALREADY_SHIPPED") }),
    });
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        { fulfillment: fulfillmentDto({ id: "ful-1" }), shipment: { outcome: "not_found" } },
      ],
    });
    await show();

    expect(screen.queryByTestId("create-form")).toBeNull();
    expect(screen.getByRole("note")).toHaveTextContent(
      en.carrierShipping.errors["ALREADY_SHIPPED"] as string,
    );
  });

  it("a failed shipment read stays a visible 'unavailable' for that fulfilment, beside the others", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({
        partial: true,
        facts: target(false, null, "CARRIER_PARTIAL_UNSUPPORTED"),
      }),
    });
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        {
          fulfillment: fulfillmentDto({ id: "ful-1" }),
          shipment: { outcome: "error", message: "x" },
        },
        { fulfillment: fulfillmentDto({ id: "ful-2" }), shipment: shipmentOf("s2", "TRK-2") },
      ],
    });
    await show();
    expect(screen.getByText(en.orderDetail.shippingUnavailable)).toBeInTheDocument();
    expect(within(document.body).getByText("TRK-2")).toBeInTheDocument();
  });

  it.each([
    ["not_found", en.orderDetail.shippingUnavailable],
    ["error", en.orderDetail.shippingUnavailable],
    ["unauthorized", en.orderDetail.shippingUnavailable],
  ])("a %s fulfilment list is its own message, never a create form", async (outcome, text) => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: true }) });
    mocks.load.mockResolvedValue({ outcome });
    await show();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByTestId("create-form")).toBeNull();
  });

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)(
    "T3-4 (%s): a missing list route (404) is UNAVAILABLE, only a successful empty list is 'not fulfilled yet'",
    async (locale, dictionary) => {
      cookie.locale = locale;
      mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: true }) });

      mocks.load.mockResolvedValue({ outcome: "not_found" });
      const missing = await show();
      expect(screen.getByText(dictionary.orderDetail.shippingUnavailable)).toBeInTheDocument();
      expect(screen.queryByText(dictionary.orderDetail.shippingNotYetFulfilled)).toBeNull();
      missing.unmount();

      mocks.load.mockResolvedValue({ outcome: "ok", entries: [] });
      await show();
      expect(screen.getByText(dictionary.orderDetail.shippingNotYetFulfilled)).toBeInTheDocument();
      expect(screen.queryByText(dictionary.orderDetail.shippingUnavailable)).toBeNull();
    },
  );

  it("an empty successful list is 'not fulfilled yet', no form", async () => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: true }) });
    mocks.load.mockResolvedValue({ outcome: "ok", entries: [] });
    await show();
    expect(screen.getByText(en.orderDetail.shippingNotYetFulfilled)).toBeInTheDocument();
    expect(screen.queryByTestId("create-form")).toBeNull();
  });
});

describe("shipment page — an older API", () => {
  it("keeps the singular newest read and today's create form", async () => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: oldApiOrder() });
    mocks.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-9" }),
    });
    mocks.shipmentByFulfillment.mockResolvedValue({ outcome: "not_found" });
    await show();

    expect(mocks.load).not.toHaveBeenCalled();
    expect(screen.getByTestId("create-form")).toHaveAttribute("data-fulfillment", "ful-9");
  });
});
