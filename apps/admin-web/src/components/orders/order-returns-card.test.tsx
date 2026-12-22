import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ORDER_ID, OTHER_RETURN_ID, returnJson, returnListJson } from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/** Wave 3b-1b-3 — the order page's card: a read-only summary of ALL returns and the link; no operation lives here. */
const api = vi.hoisted(() => ({ fetchReturnByOrder: vi.fn(), fetchReturnsByOrder: vi.fn() }));
vi.mock("@/lib/api/returns", () => api);

const { OrderReturnsCard } = await import("./order-returns-card");

const show = async () => render(await OrderReturnsCard({ orderId: ORDER_ID, t: en, locale: "en" }));
const list = (overrides: Record<string, unknown>) =>
  api.fetchReturnsByOrder.mockResolvedValue({ outcome: "ok", list: returnListJson(overrides) });
const manage = (name: string) => screen.getByRole("link", { name });

beforeEach(() => {
  expect.hasAssertions();
  vi.resetAllMocks();
});

describe("OrderReturnsCard", () => {
  it("summarizes every return and links to the returns page, with no form and no button", async () => {
    list({
      items: [
        returnJson({ rmaNumber: "RMA-1" }),
        returnJson({
          id: OTHER_RETURN_ID,
          rmaNumber: "RMA-2",
          status: "refund_requested",
          refundOutcome: "refund",
          refundAmountMinor: 500,
          refundCurrency: "EGP",
        }),
      ],
    });
    await show();
    expect(screen.getByText("RMA-1")).toBeInTheDocument();
    expect(screen.getByText("RMA-2")).toBeInTheDocument();
    expect(screen.getByText(en.returnStatus.refund_requested)).toBeInTheDocument();
    expect(manage(en.orderDetail.manageReturn)).toHaveAttribute(
      "href",
      `/orders/${ORDER_ID}/returns`,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("offers to open one when there is none", async () => {
    list({ items: [] });
    await show();
    expect(screen.getByText(en.orderDetail.returnsNotRequested)).toBeInTheDocument();
    expect(manage(en.orderDetail.openReturn)).toBeInTheDocument();
  });

  it("never reads an unreadable return as no returns", async () => {
    list({ items: [], unreadable: [{ returnId: OTHER_RETURN_ID, orderRef: ORDER_ID }] });
    await show();
    expect(screen.getByText(en.returnScreen.unreadable)).toBeInTheDocument();
    expect(screen.queryByText(en.orderDetail.returnsNotRequested)).toBeNull();
  });

  it("says a failed read is unavailable", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "error", message: "x" });
    await show();
    expect(screen.getByText(en.orderDetail.returnsUnavailable)).toBeInTheDocument();
  });

  it("falls back to the single old read on an old API, with the update note", async () => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "legacy" });
    api.fetchReturnByOrder.mockResolvedValue({
      outcome: "ok",
      returnRequest: returnJson({ rmaNumber: "RMA-9" }),
    });
    await show();
    expect(screen.getByText("RMA-9")).toBeInTheDocument();
    expect(screen.getByText(en.returnScreen.legacy)).toBeInTheDocument();
  });
});
