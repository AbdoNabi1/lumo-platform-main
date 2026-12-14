import type { ReactNode } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fulfillmentDto, newApiOrder } from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";

// Wave 3b-1b-2 (R7): the per-fulfilment route reads the fulfilment BY ID and renders no control until its
// `orderRef` equals the route's order id. Everything around the page is stubbed; the lifecycle actions card is
// replaced by a marker that exposes exactly which ids it was given.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  fetchFulfillmentById: vi.fn(),
  readSession: vi.fn(),
}));

vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/fulfillment", () => ({ fetchFulfillmentById: mocks.fetchFulfillmentById }));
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
vi.mock("@/components/orders/fulfillment-lifecycle-actions", () => ({
  FulfillmentLifecycleActions: (props: {
    orderId: string;
    fulfillmentOrderId: string;
    status: string;
    canMarkShipped: boolean;
    canManage: boolean;
    orderAllowsShipping: boolean;
  }) => (
    <div
      data-testid="lifecycle-actions"
      data-order={props.orderId}
      data-fulfillment={props.fulfillmentOrderId}
      data-status={props.status}
      data-can-ship={String(props.canMarkShipped)}
      data-can-manage={String(props.canManage)}
      data-allows={String(props.orderAllowsShipping)}
    />
  ),
}));

const { default: Page } = await import("./page");

const show = async (orderId = "order-1", fulfillmentId = "ful-1") =>
  render(await Page({ params: Promise.resolve({ orderId, fulfillmentId }) }));

beforeEach(() => {
  expect.hasAssertions();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.fetchOrder.mockResolvedValue({
    outcome: "ok",
    order: newApiOrder({ partial: true }),
  });
  mocks.fetchFulfillmentById.mockResolvedValue({
    outcome: "ok",
    fulfillment: fulfillmentDto({ id: "ful-1", status: "packing_completed", carrier: "Local" }),
  });
  mocks.readSession.mockResolvedValue({ roles: ["operator"] });
});
afterEach(cleanup);

describe("per-fulfilment page", () => {
  it("renders the summary, the items × qty from the ORDER's lines and the lifecycle actions for THIS id", async () => {
    await show();

    expect(mocks.fetchFulfillmentById).toHaveBeenCalledWith("ful-1");
    expect(
      screen.getByRole("heading", { level: 1, name: en.fulfillmentScreen.title }),
    ).toBeInTheDocument();
    // "2 × Product a": quantity from the fulfilment, name from the order line it points at
    expect(screen.getByText("Product a")).toBeInTheDocument();
    const actions = screen.getByTestId("lifecycle-actions");
    expect(actions).toHaveAttribute("data-fulfillment", "ful-1");
    expect(actions).toHaveAttribute("data-order", "order-1");
    expect(actions).toHaveAttribute("data-status", "packing_completed");
    expect(actions).toHaveAttribute("data-can-ship", "true");
    expect(actions).toHaveAttribute("data-can-manage", "true");
    expect(screen.getByRole("link", { name: en.fulfillmentScreen.back })).toHaveAttribute(
      "href",
      "/orders/order-1",
    );
  });

  it("a fulfilment that belongs to ANOTHER order is the not-found panel with NO controls (the route's order id is not a credential)", async () => {
    mocks.fetchFulfillmentById.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-1", orderRef: "order-2" }),
    });

    await show("order-1", "ful-1");

    expect(screen.getByRole("note")).toHaveTextContent(en.fulfillmentScreen.notFound);
    expect(screen.queryByTestId("lifecycle-actions")).toBeNull();
    expect(screen.queryByText("Product a")).toBeNull();
    expect(document.body).not.toHaveTextContent(en.fulfillmentScreen.title);
  });

  it("an unknown id (404) is the same not-found panel, with a link back to the order", async () => {
    mocks.fetchFulfillmentById.mockResolvedValue({ outcome: "not_found" });
    await show();
    expect(screen.getByRole("note")).toHaveTextContent(en.fulfillmentScreen.notFound);
    expect(screen.getByRole("link", { name: en.orderDetail.back })).toHaveAttribute(
      "href",
      "/orders/order-1",
    );
    expect(screen.queryByTestId("lifecycle-actions")).toBeNull();
  });

  it("forbidden and failed reads are their own explicit panels, never an empty page or controls", async () => {
    mocks.fetchFulfillmentById.mockResolvedValue({ outcome: "unauthorized", status: 403 });
    const view = await show();
    expect(screen.getByRole("note")).toHaveTextContent(en.fulfillmentScreen.forbidden);
    view.unmount();

    mocks.fetchFulfillmentById.mockResolvedValue({ outcome: "error", message: "x" });
    await show();
    expect(screen.getByRole("note")).toHaveTextContent(en.orderDetail.fulfillmentUnavailable);
    expect(screen.queryByTestId("lifecycle-actions")).toBeNull();
  });

  it.each([
    [{ outcome: "unauthorized" }, en.orderDetail.unauthorized],
    [{ outcome: "not_found" }, en.orderDetail.notFound],
    [{ outcome: "error", message: "x" }, en.orderDetail.error],
  ])(
    "the order read failing (%j) is its own panel and the fulfilment is never read",
    async (result, message) => {
      mocks.fetchOrder.mockResolvedValue(result);
      await show();
      expect(screen.getByRole("note")).toHaveTextContent(message);
      expect(mocks.fetchFulfillmentById).not.toHaveBeenCalled();
    },
  );

  it("a viewer (no fulfillment:ship) gets no Mark-as-shipped permission; a cancelled order allows no NEW hand-off", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    mocks.fetchOrder.mockResolvedValue({
      outcome: "ok",
      order: newApiOrder({ partial: true, status: "cancelled" }),
    });

    await show();

    const actions = screen.getByTestId("lifecycle-actions");
    expect(within(document.body).getByTestId("lifecycle-actions")).toBe(actions);
    expect(actions).toHaveAttribute("data-can-ship", "false");
    expect(actions).toHaveAttribute("data-can-manage", "false");
    expect(actions).toHaveAttribute("data-allows", "false");
  });
});
