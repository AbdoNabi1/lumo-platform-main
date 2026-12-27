import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

const actions = vi.hoisted(() => ({ action: vi.fn() }));
/** Every server action of these forms is the same spy: one form is drawn at a time. */
const every = vi.hoisted(
  () =>
    (...names: string[]) =>
      Object.fromEntries(names.map((name) => [name, actions.action])),
);
vi.mock("@/app/orders/[orderId]/shipment/actions", () => every("createShipmentAction"));
vi.mock("@/app/orders/actions", () => every("createOrderFromCheckoutAction"));
vi.mock("@/app/inventory/actions", () =>
  every(
    "reserveStockAction",
    "transferStockAction",
    "releaseReservationAction",
    "commitReservationAction",
  ),
);
vi.mock("@/app/pricing/actions", () =>
  every(
    "activatePriceListAction",
    "changePriceAction",
    "createPriceAction",
    "createPriceListAction",
    "createPricingRuleAction",
    "createTaxClassAction",
    "publishPriceAction",
  ),
);
vi.mock("@/app/orders/[orderId]/returns/actions", () =>
  every(
    "acceptReturnItemsAction",
    "advanceReturnAction",
    "decideReturnAction",
    "generateRmaAction",
    "receiveReturnAction",
    "recordInspectionAction",
    "resolveReturnAction",
  ),
);

const { ShipmentCreateForm } = await import("./orders/shipment-create-form");
const { OrderFromCheckoutForm } = await import("./orders/order-from-checkout-form");
const { ReturnLifecycleActions } = await import("./orders/return-lifecycle-actions");
const { ReleaseReservationForm, CommitReservationForm } =
  await import("./inventory/inventory-operations-forms");
const pricing = await import("./pricing/pricing-operations-forms");

const item = {
  orderItemRef: "item-1",
  productRef: "product-1",
  quantity: 2,
  reasonCode: "damaged",
  reasonNote: null,
  disposition: null,
};
const returns = (status: string, t: Dictionary) => (
  <ReturnLifecycleActions orderId="o-1" returnId="r-1" status={status} items={[item]} t={t} />
);

type Case = readonly [
  name: string,
  form: (t: Dictionary) => ReactElement,
  submit: (t: Dictionary) => string,
];

const FORMS: readonly Case[] = [
  [
    "parcel",
    (t) => <ShipmentCreateForm orderId="o-1" fulfillmentOrderId="f-1" t={t} />,
    (t) => t.shipmentCreateForm.submit,
  ],
  [
    "order from checkout",
    (t) => <OrderFromCheckoutForm t={t} />,
    (t) => t.orderFromCheckout.submit,
  ],
  ["create price list", (t) => <pricing.CreatePriceListForm t={t} />, (t) => t.pricingPage.create],
  [
    "activate price list",
    (t) => <pricing.ActivatePriceListForm t={t} />,
    (t) => t.pricingPage.activate,
  ],
  ["create price", (t) => <pricing.CreatePriceForm t={t} />, (t) => t.pricingPage.create],
  ["change price", (t) => <pricing.ChangePriceForm t={t} />, (t) => t.pricingPage.save],
  ["publish price", (t) => <pricing.PublishPriceForm t={t} />, (t) => t.pricingPage.publish],
  ["tax class", (t) => <pricing.CreateTaxClassForm t={t} />, (t) => t.pricingPage.create],
  ["release", (t) => <ReleaseReservationForm t={t} />, (t) => t.inventoryPage.release],
  ["commit", (t) => <CommitReservationForm t={t} />, (t) => t.inventoryPage.commit],
  ["return decision", (t) => returns("requested", t), (t) => t.returnLifecycle.reject],
  ["return RMA", (t) => returns("approved", t), (t) => t.returnLifecycle.generateRma],
  ["return receipt", (t) => returns("rma_generated", t), (t) => t.returnLifecycle.recordReceipt],
  [
    "return inspection",
    (t) => returns("package_received", t),
    (t) => t.returnLifecycle.inspectionFail,
  ],
  [
    "return acceptance",
    (t) => returns("inspection_completed", t),
    (t) => t.returnLifecycle.acceptItems,
  ],
  ["return resolution", (t) => returns("items_accepted", t), (t) => t.returnLifecycle.resolve],
];

/** Types something of its own into every box and picks the last choice of every list. */
function fill(): () => string[] {
  const boxes = [
    ...document.querySelectorAll<HTMLInputElement>("form input:not([type=hidden])"),
    ...document.querySelectorAll<HTMLSelectElement>("form select"),
  ];
  boxes.forEach((box, index) => {
    const value = box instanceof HTMLSelectElement ? [...box.options].at(-1)!.value : `v${index}`;
    fireEvent.change(box, { target: { value } });
  });
  return () => boxes.map((box) => box.value);
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  actions.action.mockReset();
});

describe.each([
  ["English", en],
  ["Arabic", ar],
] as const)("in %s", (_language, t) => {
  describe.each(FORMS)("the %s form", (_name, form, submit) => {
    it("keeps what was typed after a refusal", async () => {
      actions.action.mockResolvedValue({
        status: "error",
        message: t.formErrors.invalid,
        fieldErrors: {},
      });
      render(form(t));
      const values = fill();
      const typed = values();

      press(submit(t));

      expect(await screen.findByText(t.formErrors.invalid)).toBeInTheDocument();
      expect(values()).toEqual(typed);
    });

    it("is still emptied by a success", async () => {
      actions.action.mockResolvedValue({ status: "success", createdId: "new-1" });
      render(form(t));
      const values = fill();
      const typed = values();

      press(submit(t));

      await waitFor(() => expect(values()).not.toEqual(typed));
    });
  });

  it("keeps every parcel row after a refusal", async () => {
    actions.action.mockResolvedValue({
      status: "error",
      message: t.formErrors.invalid,
      fieldErrors: { "packageWeightGrams-1": t.formErrors.invalid },
    });
    render(<ShipmentCreateForm orderId="o-1" fulfillmentOrderId="f-1" t={t} />);
    press(t.shipmentCreateForm.addPackage);
    const values = fill();
    const typed = values();

    press(t.shipmentCreateForm.submit);

    const second = () => screen.getAllByLabelText(t.shipmentCreateForm.weightGramsLabel)[1];
    await waitFor(() => expect(second()).toHaveAttribute("aria-invalid", "true"));
    expect(values()).toEqual(typed);
    expect(typed).toHaveLength(6);
  });
});

describe.each([
  ["approve", "requested", en.returnLifecycle.approve, "approved", "true"],
  ["reject", "requested", en.returnLifecycle.reject, "approved", "false"],
  ["pass", "package_received", en.returnLifecycle.inspectionPass, "passed", "true"],
  ["fail", "package_received", en.returnLifecycle.inspectionFail, "passed", "false"],
] as const)("the %s button", (_name, status, button, field, value) => {
  it("is still the answer that is sent", async () => {
    actions.action.mockResolvedValue({ status: "success" });
    render(returns(status, en));

    press(button);

    await waitFor(() => expect(actions.action).toHaveBeenCalledTimes(1));
    expect((actions.action.mock.calls[0]?.[1] as FormData).getAll(field)).toEqual([value]);
  });
});
