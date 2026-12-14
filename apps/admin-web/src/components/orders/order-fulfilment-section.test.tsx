import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { fulfillmentDto, LINE_A } from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";

// The server half of the cards: it must never turn a failed read into "no fulfilments".
const mocks = vi.hoisted(() => ({ fetchFulfillmentsByOrder: vi.fn() }));
vi.mock("@/lib/api/fulfillment", () => ({
  fetchFulfillmentsByOrder: mocks.fetchFulfillmentsByOrder,
}));
vi.mock("./order-fulfilment-cards", () => ({
  OrderFulfilmentCards: (props: {
    orderId: string;
    canShip: boolean;
    orderAllowsShipping: boolean;
    list: { kind: string; fulfillments?: readonly { id: string }[] };
  }) => (
    <div
      data-testid="cards"
      data-order={props.orderId}
      data-kind={props.list.kind}
      data-ids={(props.list.fulfillments ?? []).map((entry) => entry.id).join(",")}
      data-can-ship={String(props.canShip)}
      data-allows={String(props.orderAllowsShipping)}
    />
  ),
}));

const { OrderFulfilmentSection } = await import("./order-fulfilment-section");

const show = async () =>
  render(
    await OrderFulfilmentSection({
      orderId: "order-1",
      lines: [LINE_A],
      canShip: true,
      orderAllowsShipping: false,
      t: en,
      locale: "en",
    }),
  );

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchFulfillmentsByOrder.mockReset();
});

describe("OrderFulfilmentSection", () => {
  it("passes the oldest-first collection and the ship gates through", async () => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({
      outcome: "ok",
      fulfillments: [fulfillmentDto({ id: "ful-1" }), fulfillmentDto({ id: "ful-2" })],
    });
    await show();
    const cards = screen.getByTestId("cards");
    expect(mocks.fetchFulfillmentsByOrder).toHaveBeenCalledWith("order-1");
    expect(cards).toHaveAttribute("data-kind", "ok");
    expect(cards).toHaveAttribute("data-ids", "ful-1,ful-2");
    expect(cards).toHaveAttribute("data-can-ship", "true");
    expect(cards).toHaveAttribute("data-allows", "false");
  });

  it("a successful empty collection is ok with none", async () => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({ outcome: "ok", fulfillments: [] });
    await show();
    expect(screen.getByTestId("cards")).toHaveAttribute("data-kind", "ok");
    expect(screen.getByTestId("cards")).toHaveAttribute("data-ids", "");
  });

  it("a 403 is forbidden — not an empty list", async () => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue({ outcome: "unauthorized", status: 403 });
    await show();
    expect(screen.getByTestId("cards")).toHaveAttribute("data-kind", "forbidden");
  });

  it.each([
    { outcome: "unauthorized" },
    { outcome: "not_found" },
    { outcome: "error", message: "boom" },
  ])("%j is unavailable — never an empty list", async (result) => {
    mocks.fetchFulfillmentsByOrder.mockResolvedValue(result);
    await show();
    expect(screen.getByTestId("cards")).toHaveAttribute("data-kind", "unavailable");
  });
});
