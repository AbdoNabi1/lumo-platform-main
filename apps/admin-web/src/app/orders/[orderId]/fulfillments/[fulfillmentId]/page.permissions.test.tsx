import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fulfillmentDto, newApiOrder } from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";

// Wave 3b-1b-2 fix round 1 (T3-5): the REAL lifecycle-actions card on the per-fulfilment page — reserve, advance
// and the webhook recorder follow the server-derived operator permission, like Mark as shipped. Not stubbed.
const mocks = vi.hoisted(() => ({
  fetchOrder: vi.fn(),
  fetchFulfillmentById: vi.fn(),
  readSession: vi.fn(),
}));

vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  advanceFulfillmentAction: vi.fn(),
  recordFulfillmentWebhookAction: vi.fn(),
  reserveFulfillmentAction: vi.fn(),
  markFulfillmentShippedAction: vi.fn(),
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

const { default: Page } = await import("./page");
const show = async (status: string) => {
  mocks.fetchFulfillmentById.mockResolvedValue({
    outcome: "ok",
    fulfillment: fulfillmentDto({ id: "ful-1", status }),
  });
  return render(
    await Page({ params: Promise.resolve({ orderId: "order-1", fulfillmentId: "ful-1" }) }),
  );
};

beforeEach(() => {
  expect.hasAssertions();
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.fetchOrder.mockResolvedValue({ outcome: "ok", order: newApiOrder({ partial: true }) });
});
afterEach(cleanup);

const L = en.fulfillmentLifecycle;

describe("per-fulfilment page — lifecycle controls follow the server's permission", () => {
  it.each(["operator", "admin"])(
    "a %s sees reserve, advance and the webhook recorder",
    async (role) => {
      mocks.readSession.mockResolvedValue({ roles: [role] });
      await show("created");
      expect(screen.getByRole("button", { name: L.reserve })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: L.advance })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: L.recordWebhook })).toBeInTheDocument();
    },
  );

  it("a viewer sees NONE of them, at any status", async () => {
    mocks.readSession.mockResolvedValue({ roles: ["viewer"] });
    for (const status of ["created", "packing_completed", "in_transit"]) {
      const view = await show(status);
      for (const name of [L.reserve, L.advance, L.recordWebhook, L.markShipped]) {
        expect(screen.queryByRole("button", { name })).toBeNull();
      }
      expect(screen.queryByText(L.title)).toBeNull();
      view.unmount();
    }
  });
});
