import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { FulfillmentLifecycleActions } from "./fulfillment-lifecycle-actions";

vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  advanceFulfillmentAction: vi.fn(),
  markFulfillmentShippedAction: vi.fn(),
  recordFulfillmentWebhookAction: vi.fn(),
  reserveFulfillmentAction: vi.fn(),
  shipFulfillmentAction: vi.fn(),
}));

function mount(
  status: string,
  options: { readonly canMarkShipped?: boolean; readonly t?: Dictionary } = {},
) {
  return render(
    <FulfillmentLifecycleActions
      orderId="order-1"
      fulfillmentOrderId="ful-1"
      status={status}
      canMarkShipped={options.canMarkShipped ?? true}
      canManage
      t={options.t ?? en}
    />,
  );
}

const SEVEN = [
  "created",
  "reservation_requested",
  "confirmed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
] as const;

const markShipped = () =>
  screen.queryByRole("button", { name: en.fulfillmentLifecycle.markShipped });

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(cleanup);

describe("FulfillmentLifecycleActions — Mark as shipped", () => {
  it.each(SEVEN)("an operator or admin gets the dialog trigger at %s", (status) => {
    mount(status);
    expect(markShipped()).toBeInTheDocument();
  });

  it.each([
    "failed",
    "shipment_created",
    "tracking_assigned",
    "shipment_dispatched",
    "in_transit",
    "out_for_delivery",
    "delivered",
    "delivery_failed",
    "returned",
    "cancelled",
    "closed",
  ])("is not offered at %s (a carrier owns it, it already shipped, or it ended)", (status) => {
    mount(status);
    expect(markShipped()).toBeNull();
  });

  it.each(SEVEN)("a viewer (no fulfillment:ship) sees no hand-off control at %s", (status) => {
    mount(status, { canMarkShipped: false });
    expect(markShipped()).toBeNull();
    expect(screen.queryByText(en.fulfillmentLifecycle.markShippedHelp)).toBeNull();
  });

  it('the old "Request shipment" button and its copy are gone at every status', () => {
    for (const status of [...SEVEN, "shipment_created", "tracking_assigned"]) {
      const view = mount(status);
      expect(screen.queryByRole("button", { name: /request shipment/i })).toBeNull();
      expect(view.container.textContent).not.toMatch(/request shipment/i);
      view.unmount();
    }
    const dictionary = en.fulfillmentLifecycle as Record<string, unknown>;
    expect(dictionary["ship"]).toBeUndefined();
    expect(dictionary["shipping"]).toBeUndefined();
    const arabic = ar.fulfillmentLifecycle as Record<string, unknown>;
    expect(arabic["ship"]).toBeUndefined();
    expect(arabic["shipping"]).toBeUndefined();
  });

  it("at packing_completed the card offers the dialog and the webhook recorder, and an advance dropdown with NO shipment_created / tracking_assigned / dispatched", () => {
    mount("packing_completed");
    expect(markShipped()).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(
      screen.getByRole("button", { name: en.fulfillmentLifecycle.recordWebhook }),
    ).toBeInTheDocument();
  });

  it("the generic advance dropdown never lists a carrier-managed or dispatch target", () => {
    for (const status of [
      "packing_completed",
      "shipment_created",
      "tracking_assigned",
      "picking_started",
    ]) {
      const view = mount(status);
      const select = screen.queryByRole("combobox");
      if (select !== null) {
        const offered = within(select)
          .getAllByRole("option")
          .map((option) => (option as HTMLOptionElement).value);
        for (const forbidden of ["shipment_created", "tracking_assigned", "shipment_dispatched"]) {
          expect(offered).not.toContain(forbidden);
        }
      }
      view.unmount();
    }
  });

  it("the Actions heading is the stable focus anchor the dialog hands focus to after a hand-off", () => {
    mount("packing_completed");
    const heading = screen.getByText(en.fulfillmentLifecycle.title);
    expect(heading).toHaveAttribute("id", "fulfillment-actions-heading");
    expect(heading).toHaveAttribute("tabindex", "-1");
  });

  it("renders the Arabic trigger", () => {
    mount("packing_completed", { t: ar });
    expect(
      screen.getByRole("button", { name: ar.fulfillmentLifecycle.markShipped }),
    ).toBeInTheDocument();
  });

  it("every lifecycle form carries the fulfilment UI version and both ids (stale-tab protection)", () => {
    // created: reserve + advance + webhook forms; the Mark-as-shipped dialog builds its own FormData.
    const { container } = mount("created");
    const forms = [...container.querySelectorAll("form")];
    expect(forms.length).toBeGreaterThanOrEqual(3);
    for (const form of forms) {
      expect(form.querySelector('input[name="fulfillmentUiVersion"]')).toHaveAttribute(
        "value",
        "w3b1b2",
      );
      expect(form.querySelector('input[name="orderId"]')).toHaveAttribute("value", "order-1");
      expect(form.querySelector('input[name="fulfillmentOrderId"]')).toHaveAttribute(
        "value",
        "ful-1",
      );
    }
  });
});
