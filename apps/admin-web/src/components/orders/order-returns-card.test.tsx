import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { returnableLine } from "@/components/orders/returns/test-harness";
import {
  LINE_A,
  ORDER_ID,
  OTHER_RETURN_ID,
  returnJson,
  returnListJson,
} from "@/lib/returns/test-fixtures";
import { en } from "@/messages/en";

/** Wave 3b-1b-3 — the order page's card: a read-only summary of ALL returns and the link; no operation lives here. */
const api = vi.hoisted(() => ({ fetchReturnByOrder: vi.fn(), fetchReturnsByOrder: vi.fn() }));
vi.mock("@/lib/api/returns", () => api);

const { OrderReturnsCard } = await import("./order-returns-card");

const orderItems = [{ id: LINE_A, name: "Mug", variantTitle: "Large" }];
const show = async () =>
  render(await OrderReturnsCard({ orderId: ORDER_ID, orderItems, t: en, locale: "en" }));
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
    list({ items: [], returnable: [returnableLine(LINE_A, 1)] });
    await show();
    expect(screen.getByText(en.orderDetail.returnsNotRequested)).toBeInTheDocument();
    expect(manage(en.orderDetail.openReturn)).toBeInTheDocument();
  });

  it("names each line with its variant, and marks the newest without reordering", async () => {
    list({
      items: [
        returnJson({ rmaNumber: "RMA-1" }),
        returnJson({ id: OTHER_RETURN_ID, rmaNumber: "RMA-2" }),
      ],
    });
    await show();
    expect(document.body.textContent).toContain("Mug · Large × 2");
    const marked = screen.getByText(en.returnScreen.newest).closest("[data-return]");
    expect(marked).toHaveTextContent("RMA-2");
    expect(document.body.textContent).toMatch(/RMA-1.*RMA-2/);
  });

  it.each([
    ["refuses new returns", { createRefusal: "RETURN_ORDER_NOT_SHIPPED" }],
    ["is blocked", { blocked: { code: "RETURN_REVIEW_REQUIRED", reasons: [] } }],
  ])("never says none was requested when the order %s", async (_n, overrides) => {
    list({ items: [], returnable: [returnableLine(LINE_A, 0)], ...overrides });
    await show();
    const said =
      "createRefusal" in overrides ? en.returnScreen.createRefused : en.returnScreen.blocked;
    expect(screen.getByText(said)).toBeInTheDocument();
    expect(screen.queryByText(en.orderDetail.returnsNotRequested)).toBeNull();
    expect(screen.queryByRole("link", { name: en.orderDetail.openReturn })).toBeNull();
    expect(manage(en.orderDetail.viewReturns)).toBeInTheDocument();
  });

  it("offers only a view when nothing can be returned", async () => {
    list({ items: [], returnable: [returnableLine(LINE_A, 0)] });
    await show();
    expect(screen.getByText(en.orderDetail.returnsNotRequested)).toBeInTheDocument();
    expect(manage(en.orderDetail.viewReturns)).toBeInTheDocument();
  });

  it.each([
    ["none", { outcome: "not_found" }, en.orderDetail.returnsNotRequested],
    ["a failed read", { outcome: "error" }, en.orderDetail.returnsUnavailable],
  ])("says %s for an older API", async (_n, answer, said) => {
    api.fetchReturnsByOrder.mockResolvedValue({ outcome: "legacy" });
    api.fetchReturnByOrder.mockResolvedValue(answer);
    await show();
    expect(screen.getByText(en.returnScreen.legacy)).toBeInTheDocument();
    expect(screen.getByText(said)).toBeInTheDocument();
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
    expect(screen.queryByText(en.orderDetail.returnsNotRequested)).toBeNull();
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
