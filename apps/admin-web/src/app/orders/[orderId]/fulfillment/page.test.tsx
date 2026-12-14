import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fulfillmentDto, newApiOrder, oldApiOrder } from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";

// Wave 3b-1b-2 (R7): the OLD fulfilment route. Redirect rules, none of which can loop: errors / forbidden are
// panels; an old API keeps the legacy body; the new API redirects to the newest fulfilment or to the order.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  fetchFulfillmentByOrder: vi.fn(),
  fetchFulfillmentsByOrder: vi.fn(),
  readSession: vi.fn(),
  redirect: vi.fn(),
}));

vi.mock("@/lib/api/orders", () => ({ fetchOrder: mocks.fetchOrder }));
vi.mock("@/lib/api/fulfillment", () => ({
  fetchFulfillmentByOrder: mocks.fetchFulfillmentByOrder,
  fetchFulfillmentsByOrder: mocks.fetchFulfillmentsByOrder,
}));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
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
  FulfillmentLifecycleActions: (props: { fulfillmentOrderId: string }) => (
    <div data-testid="lifecycle-actions" data-fulfillment={props.fulfillmentOrderId} />
  ),
}));
vi.mock("@/components/orders/fulfill-items-button", () => ({
  FulfillItemsButton: (props: { mode: string; lines: readonly { quantity: number }[] }) => (
    <div
      data-testid="fulfill-button"
      data-mode={props.mode}
      data-quantities={props.lines.map((line) => line.quantity).join(",")}
    />
  ),
}));

const { default: Page } = await import("./page");

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`NEXT_REDIRECT ${url}`);
  }
}

const show = async () => render(await Page({ params: Promise.resolve({ orderId: "order-1" }) }));
const redirectTarget = async (): Promise<string> => {
  try {
    await Page({ params: Promise.resolve({ orderId: "order-1" }) });
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    throw error;
  }
  throw new Error("no redirect happened");
};

beforeEach(() => {
  expect.hasAssertions();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.redirect.mockImplementation((url: string) => {
    throw new Redirected(url);
  });
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: true }) });
  mocks.readSession.mockResolvedValue({ roles: ["operator"] });
});
afterEach(cleanup);

describe("old route /orders/[orderId]/fulfillment — the new API", () => {
  it("redirects a non-empty collection to the NEWEST (last of the oldest-first list)", async () => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillments: [fulfillmentDto({ id: "ful-1" }), fulfillmentDto({ id: "ful-2" })],
    });
    expect(await redirectTarget()).toBe("/orders/order-1/fulfillments/ful-2");
  });

  it("redirects an empty collection to the ORDER page (its items card is the creation surface), not to a create form", async () => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({ outcome: "ok", fulfillments: [] });
    expect(await redirectTarget()).toBe("/orders/order-1");
    expect(mocks.fetchFulfillmentByOrder).not.toHaveBeenCalled();
  });

  it.each([
    [{ outcome: "unauthorized", status: 403 }, en.fulfillmentScreen.forbidden],
    [{ outcome: "error", message: "x" }, en.orderDetail.fulfillmentUnavailable],
    [{ outcome: "not_found" }, en.orderDetail.fulfillmentUnavailable],
  ])(
    "%j is an explicit panel — never a redirect, never the create form (no loop)",
    async (list, message) => {
      mocks.fetchFulfillmentsByOrder.mockResolvedValue(list);
      await show();
      expect(screen.getByRole("note")).toHaveTextContent(message);
      expect(mocks.redirect).not.toHaveBeenCalled();
      expect(screen.queryByTestId("fulfill-button")).toBeNull();
      expect(screen.queryByTestId("lifecycle-actions")).toBeNull();
    },
  );

  it("whole-order-only (flag off) redirects the same way — the readers are the new ones", async () => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: false }) });
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillments: [fulfillmentDto({ id: "ful-1" })],
    });
    expect(await redirectTarget()).toBe("/orders/order-1/fulfillments/ful-1");
  });
});

describe("old route — order read failures never redirect", () => {
  it.each([
    [{ outcome: "unauthorized" }, en.orderDetail.unauthorized],
    [{ outcome: "not_found" }, en.orderDetail.notFound],
    [{ outcome: "error", message: "x" }, en.orderDetail.error],
  ])("%j is its own panel", async (result, message) => {
    mocks.fetchOrder.mockResolvedValue(result);
    await show();
    expect(screen.getByRole("note")).toHaveTextContent(message);
    expect(mocks.redirect).not.toHaveBeenCalled();
    expect(mocks.fetchFulfillmentsByOrder).not.toHaveBeenCalled();
  });
});

describe("old route — an OLD API keeps the legacy body (no new route is touched)", () => {
  beforeEach(() => {
    mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: oldApiOrder() });
  });

  it("with a fulfilment: the singular read's summary and ITS actions; the new list route is never called", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillment: fulfillmentDto({ id: "ful-7" }),
    });
    await show();
    expect(screen.getByTestId("lifecycle-actions")).toHaveAttribute("data-fulfillment", "ful-7");
    expect(mocks.fetchFulfillmentsByOrder).not.toHaveBeenCalled();
    expect(mocks.redirect).not.toHaveBeenCalled();
  });

  it("with none: whole-order creation only — every line at its full ordered quantity, no item picker", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "not_found" });
    await show();
    const button = screen.getByTestId("fulfill-button");
    expect(button).toHaveAttribute("data-mode", "unsupported");
    expect(button).toHaveAttribute("data-quantities", "5,2");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("spinbutton")).toBeNull();
    expect(screen.getByText(en.fulfillmentCreateForm.wholeOrderOnly)).toBeInTheDocument();
  });

  it("a failed singular read is an unavailable card, not the create form", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    await show();
    expect(screen.getByText(en.orderDetail.fulfillmentUnavailable)).toBeInTheDocument();
    expect(screen.queryByTestId("fulfill-button")).toBeNull();
  });
});
