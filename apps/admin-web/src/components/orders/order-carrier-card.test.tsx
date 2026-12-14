import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { CarrierShipmentViewDto } from "@/lib/api/carrier-shipments";
import { ar } from "@/messages/ar";
import { OrderCarrierCard } from "./order-carrier-card";

vi.mock("@/app/orders/carrier-actions", () => ({
  shipWithCarrierAction: vi.fn(),
  retryCarrierShipmentAction: vi.fn(),
  cancelCarrierShipmentAction: vi.fn(),
  bulkShipWithCarrierAction: vi.fn(),
}));

type Shipment = NonNullable<CarrierShipmentViewDto["shipment"]>;
const carriers = [{ key: "bosta", displayName: "Bosta" }];

function shipment(overrides: Partial<Shipment> = {}): Shipment {
  return {
    id: "s1",
    fulfillmentRef: "f1",
    status: "label_created",
    carrier: "bosta",
    carrierService: null,
    trackingNumber: "TN123",
    shippedAt: null,
    deliveredAt: null,
    carrierDeliveryId: "d1",
    needsReview: false,
    trackingEvents: [
      { description: "Received at warehouse", location: null, occurredAt: "2026-11-10T10:00:00Z" },
    ],
    ...overrides,
  };
}

function view(
  next: Shipment | null,
  list: CarrierShipmentViewDto["carriers"] = carriers,
): CarrierShipmentViewDto {
  return { fulfillmentOrderId: next === null ? null : "f1", shipment: next, carriers: list };
}

function card(data: CarrierShipmentViewDto, fulfillmentStatus = "unfulfilled") {
  return render(
    <OrderCarrierCard
      orderId="order-1"
      fulfillmentStatus={fulfillmentStatus as "unfulfilled"}
      view={data}
      t={ar}
      locale="ar"
    />,
  );
}
const shipButton = () => screen.queryByRole("button", { name: "اشحن مع بوسطة" });

beforeEach(() => {
  expect.hasAssertions();
});

describe("OrderCarrierCard", () => {
  it("no shipment + enabled carrier shows ship", () => {
    card(view(null));
    expect(shipButton()).toBeInTheDocument();
  });

  it("no enabled carrier and no shipment renders nothing", () => {
    const { container } = card(view(null, []));
    expect(container).toBeEmptyDOMElement();
  });

  it("a fulfilled order offers no ship", () => {
    card(view(null), "fulfilled");
    expect(shipButton()).not.toBeInTheDocument();
  });

  it("label_created shows tracking, print and cancel", () => {
    card(view(shipment()));
    expect(screen.getByText("TN123")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ar.carrierShipping.trackOnCarrier })).toHaveAttribute(
      "href",
      "https://bosta.co/tracking-shipments",
    );
    const print = screen.getByRole("link", { name: ar.carrierShipping.printWaybill });
    expect(print).toHaveAttribute("href", "/orders/awb?orderIds=order-1");
    expect(print).toHaveAttribute("target", "_blank");
    expect(print).toHaveAttribute("rel", "noopener noreferrer");
    expect(
      screen.getByRole("button", { name: ar.carrierShipping.cancelShipment }),
    ).toBeInTheDocument();
    expect(shipButton()).not.toBeInTheDocument();
  });

  it("an in-transit shipment has no cancel", () => {
    card(view(shipment({ status: "in_transit" })), "in_progress");
    expect(screen.getByText("TN123")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ar.carrierShipping.cancelShipment })).toBeNull();
    expect(shipButton()).not.toBeInTheDocument();
  });

  it.each(["created", "voided", "cancelled"])("a %s shipment shows ship", (status) => {
    card(view(shipment({ status, trackingNumber: null })));
    expect(shipButton()).toBeInTheDocument();
  });

  it("closed shows ship only while unfulfilled or in progress", () => {
    const first = card(view(shipment({ status: "closed" })), "in_progress");
    expect(shipButton()).toBeInTheDocument();
    first.unmount();
    card(view(shipment({ status: "closed" })), "fulfilled");
    expect(shipButton()).not.toBeInTheDocument();
  });

  it("needsReview shows the note and ship again, not ship", () => {
    card(view(shipment({ status: "exception", needsReview: true, trackingNumber: null })));
    expect(screen.getByText(ar.carrierShipping.needsReview)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ar.carrierShipping.shipAgain })).toBeInTheDocument();
    expect(shipButton()).not.toBeInTheDocument();
  });

  it("an exception without needsReview shows the note only", () => {
    card(view(shipment({ status: "exception", needsReview: false, trackingNumber: null })));
    expect(screen.getByText(ar.carrierShipping.needsReview)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ar.carrierShipping.shipAgain })).toBeNull();
    expect(shipButton()).not.toBeInTheDocument();
  });

  describe("the server's eligibility (wave 3b-1b-2)", () => {
    const withEligibility = (
      next: Shipment | null,
      canShip: boolean | undefined,
      shipRefusal: string | null | undefined,
    ): CarrierShipmentViewDto => ({
      ...view(next),
      ...(canShip === undefined ? {} : { canShip }),
      ...(shipRefusal === undefined ? {} : { shipRefusal }),
    });

    it("an older API (no canShip) keeps the status rule: unfulfilled ships, partially_fulfilled does not", () => {
      const first = card(withEligibility(null, undefined, undefined), "unfulfilled");
      expect(shipButton()).toBeInTheDocument();
      first.unmount();
      card(withEligibility(null, undefined, undefined), "partially_fulfilled");
      expect(shipButton()).not.toBeInTheDocument();
    });

    it("canShip=true ships even where the status rule would not (a new API decides, not the enum)", () => {
      card(withEligibility(null, true, null), "partially_fulfilled");
      expect(shipButton()).toBeInTheDocument();
    });

    it("canShip=false hides the button even on an 'unfulfilled' status and says why, localized", () => {
      card(withEligibility(null, false, "CARRIER_PARTIAL_UNSUPPORTED"), "unfulfilled");
      expect(shipButton()).not.toBeInTheDocument();
      expect(screen.getByRole("note")).toHaveTextContent(
        ar.carrierShipping.errors["CARRIER_PARTIAL_UNSUPPORTED"] as string,
      );
    });

    it.each(["ALREADY_SHIPPED", "LEGACY_FULFILMENT_AMBIGUOUS", "ORDER_NOT_OPEN"])(
      "%s has its own sentence",
      (code) => {
        card(withEligibility(null, false, code));
        const text = ar.carrierShipping.errors[code as keyof typeof ar.carrierShipping.errors];
        expect(text).toBeTruthy();
        expect(screen.getByRole("note")).toHaveTextContent(text as string);
      },
    );

    it("canShip=false without a reason shows no button and no invented note", () => {
      card(withEligibility(null, false, null));
      expect(shipButton()).not.toBeInTheDocument();
    });

    it("an existing label stays displayed when canShip=false (display is not permission to start)", () => {
      card(withEligibility(shipment(), false, "CARRIER_PARTIAL_UNSUPPORTED"));
      expect(screen.getByText("TN123")).toBeInTheDocument();
      expect(shipButton()).not.toBeInTheDocument();
    });

    it("a cancelled shipment on an ineligible order explains instead of offering to ship again", () => {
      card(
        withEligibility(
          shipment({ status: "cancelled", trackingNumber: null }),
          false,
          "ALREADY_SHIPPED",
        ),
      );
      expect(shipButton()).not.toBeInTheDocument();
      expect(screen.getByRole("note")).toHaveTextContent(
        ar.carrierShipping.errors["ALREADY_SHIPPED"] as string,
      );
    });

    it("no carrier configured shows nothing, whatever the refusal", () => {
      const { container } = render(
        <OrderCarrierCard
          orderId="order-1"
          fulfillmentStatus="unfulfilled"
          view={{ ...withEligibility(null, false, "ALREADY_SHIPPED"), carriers: [] }}
          t={ar}
          locale="ar"
        />,
      );
      expect(container).toBeEmptyDOMElement();
    });
  });

  describe("Ship again is a START: the server's canShip decides it (T3-3)", () => {
    const shipAgain = () => screen.queryByRole("button", { name: ar.carrierShipping.shipAgain });
    const stuck = (status: "exception" | "created") =>
      shipment({ status, needsReview: true, trackingNumber: null });
    const withShip = (
      next: Shipment,
      canShip: boolean | undefined,
      shipRefusal: string | null | undefined,
    ): CarrierShipmentViewDto => ({
      ...view(next),
      ...(canShip === undefined ? {} : { canShip }),
      ...(shipRefusal === undefined ? {} : { shipRefusal }),
    });

    it.each(["exception", "created"] as const)(
      "a %s shipment that needs review but is not shippable offers NO retry and explains the refusal",
      (status) => {
        card(withShip(stuck(status), false, "CARRIER_PARTIAL_UNSUPPORTED"));
        expect(shipAgain()).toBeNull();
        expect(shipButton()).not.toBeInTheDocument();
        // the review information stays; the refusal is explained instead of a start
        expect(screen.getByText(ar.carrierShipping.needsReview)).toBeInTheDocument();
        expect(screen.getAllByRole("note").map((note) => note.textContent)).toContain(
          ar.carrierShipping.errors["CARRIER_PARTIAL_UNSUPPORTED"],
        );
      },
    );

    it.each(["exception", "created"] as const)(
      "a %s shipment that needs review offers the retry when canShip is true or ABSENT (legacy)",
      (status) => {
        const first = card(withShip(stuck(status), true, null));
        expect(shipAgain()).toBeInTheDocument();
        first.unmount();
        card(withShip(stuck(status), undefined, undefined));
        expect(shipAgain()).toBeInTheDocument();
      },
    );

    it("canShip=false without a reason hides the retry without inventing a note", () => {
      card(withShip(stuck("exception"), false, null));
      expect(shipAgain()).toBeNull();
      expect(screen.getAllByRole("note")).toHaveLength(1);
    });
  });

  it("the timeline renders scans in bdi", () => {
    card(view(shipment()));
    const scan = screen.getByText("Received at warehouse");
    expect(scan.tagName).toBe("BDI");
    expect(scan).toHaveAttribute("dir", "auto");
  });
});
