import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { FulfillmentDetailDto } from "@/lib/api/fulfillment";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { FulfillmentSummary } from "./order-fulfillment-card";

const base: FulfillmentDetailDto = {
  id: "ful-1",
  orderRef: "order-1",
  status: "shipment_dispatched",
  items: [{ productRef: "product-1", quantity: 1 }],
  carrier: null,
  carrierShipmentId: null,
  trackingNumber: null,
  deliveredAt: null,
  packages: [],
};
const show = (
  over: Partial<FulfillmentDetailDto>,
  dictionary: Dictionary = en,
  locale: "en" | "ar" = "en",
) =>
  render(<FulfillmentSummary fulfillment={{ ...base, ...over }} t={dictionary} locale={locale} />);

beforeEach(() => expect.hasAssertions());
afterEach(cleanup);

describe("FulfillmentSummary — a hand-off the merchant recorded (wave 3b-1b)", () => {
  it("shows the manual carrier name, the tracking number and the dispatched date", () => {
    show({
      carrier: "Local courier",
      trackingNumber: "TRK 123",
      dispatchedAt: "2026-12-10T09:30:00.000Z",
    });

    expect(screen.getByText("Local courier")).toBeInTheDocument();
    expect(screen.getByText("TRK 123")).toBeInTheDocument();
    expect(screen.getByText(/^Shipped /)).toBeInTheDocument();
  });

  it("links an https tracking url as a safe external link", () => {
    show({ trackingUrl: "https://track.example.com/t/123?x=1" });

    const link = screen.getByRole("link", { name: "track.example.com" });
    expect(link).toHaveAttribute("href", "https://track.example.com/t/123?x=1");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it.each([
    "javascript:alert(1)",
    "data:text/html,x",
    "ftp://files.example.com/a",
    "not a url",
    "",
  ])("never turns %j into a link", (url) => {
    show({ trackingUrl: url, trackingNumber: "TRK" });

    expect(screen.queryByRole("link")).toBeNull();
  });

  it("shows nothing extra from an older API (fields absent) or older fulfilments (null)", () => {
    show({});
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/^Shipped /)).toBeNull();
    cleanup();
    show({ trackingUrl: null, dispatchedAt: null });
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText(/^Shipped /)).toBeNull();
  });

  it("renders in Arabic with the dates and ids isolated for right-to-left text", () => {
    const { container } = show(
      {
        carrier: "Local courier",
        trackingNumber: "TRK-1",
        trackingUrl: "https://t.example.com/1",
        dispatchedAt: "2026-12-10T09:30:00.000Z",
      },
      ar,
      "ar",
    );

    expect(screen.getByRole("link", { name: "t.example.com" })).toHaveAttribute(
      "href",
      "https://t.example.com/1",
    );
    expect(screen.getByText(ar.orderDetail.fulfillmentTrackingLink)).toBeInTheDocument();
    expect(screen.getByText(ar.orderDetail.fulfillmentCarrier)).toBeInTheDocument();
    expect(container.querySelectorAll("bdi").length).toBeGreaterThanOrEqual(3);
    const dispatched = ar.orderDetail.fulfillmentDispatched.split("{date}")[0]?.trim() ?? "";
    expect(within(container).getByText(new RegExp(dispatched))).toBeInTheDocument();
  });
});
