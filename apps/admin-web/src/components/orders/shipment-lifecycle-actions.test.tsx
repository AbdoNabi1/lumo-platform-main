import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { ShipmentLifecycleActions } from "./shipment-lifecycle-actions";

vi.mock("@/app/orders/[orderId]/shipment/actions", () => ({
  advanceShipmentAction: vi.fn(),
  recordShipmentWebhookAction: vi.fn(),
  retryShipmentAction: vi.fn(),
  updateShipmentTrackingAction: vi.fn(),
}));

function mount(status: string, t: Dictionary = en) {
  return render(
    <ShipmentLifecycleActions orderId="order-1" shipmentId="ship-1" status={status} t={t} />,
  );
}

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(cleanup);

describe("ShipmentLifecycleActions — the generic fake-label UI is gone", () => {
  it.each(["created", "label_created"])(
    "at %s there is no Create label / Void label button, only the honest carrier note",
    (status) => {
      mount(status);
      expect(screen.queryByRole("button", { name: /create label|void label/i })).toBeNull();
      expect(screen.getByRole("note")).toHaveTextContent(en.shipmentLifecycle.carrierLabelsNote);
    },
  );

  it.each(["carrier_accepted", "in_transit", "delivered", "rejected", "voided"])(
    "at %s the note is not shown",
    (status) => {
      mount(status);
      expect(screen.queryByRole("note")).toBeNull();
    },
  );

  it("the label copy keys are removed from both languages and the note exists in both", () => {
    for (const dictionary of [en, ar]) {
      const copy = dictionary.shipmentLifecycle as Record<string, unknown>;
      for (const key of ["createLabel", "creatingLabel", "voidLabel", "voidingLabel"]) {
        expect(copy[key]).toBeUndefined();
      }
      expect(dictionary.shipmentLifecycle.carrierLabelsNote.length).toBeGreaterThan(0);
    }
  });

  it("renders the Arabic note", () => {
    mount("created", ar);
    expect(screen.getByRole("note")).toHaveTextContent(ar.shipmentLifecycle.carrierLabelsNote);
  });

  it("the tracking scan, retry and webhook controls stay for the statuses that had them", () => {
    mount("in_transit");
    expect(
      screen.getByRole("button", { name: en.shipmentLifecycle.addTracking }),
    ).toBeInTheDocument();
    cleanup();
    mount("rejected");
    expect(screen.getByRole("button", { name: en.shipmentLifecycle.retry })).toBeInTheDocument();
  });
});
