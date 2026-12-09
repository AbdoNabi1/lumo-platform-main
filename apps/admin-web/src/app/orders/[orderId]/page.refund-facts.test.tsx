import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

// Wave 3b-1a (R4, UI side): when the API cannot read the order's money record it answers 503 and the
// page shows the existing safe error — never an order with a guessed payment status or Refund button.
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
vi.mock("@/lib/auth/session", () => ({
  readSession: mocks.readSession,
  highestRole: () => "operator",
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const { default: OrderDetailPage } = await import("./page");

const ID = "00000000-0000-4000-8000-000000000001";
const show = async () =>
  render(await OrderDetailPage({ params: Promise.resolve({ orderId: ID }) }));

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchOrder.mockReset();
  mocks.readSession.mockResolvedValue({ roles: ["operator"] });
});

describe("OrderDetailPage when the money record is unavailable", () => {
  it("a failed read (503) shows the existing error panel and no order, status or Refund button", async () => {
    mocks.fetchOrder.mockResolvedValue({
      outcome: "error",
      message: "Admin API responded with status 503",
    });

    await show();

    expect(screen.getByText(en.orderDetail.error)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    expect(screen.queryByText("Paid")).toBeNull();
    expect(screen.queryByText("Refunded")).toBeNull();
    expect(screen.queryByText("Partially refunded")).toBeNull();
    expect(document.body).not.toHaveTextContent("503");
  });
});
