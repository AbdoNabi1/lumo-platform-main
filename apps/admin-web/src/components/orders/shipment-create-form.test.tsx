import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import { ShipmentCreateForm } from "./shipment-create-form";

const createShipmentAction =
  vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>();
vi.mock("@/app/orders/[orderId]/shipment/actions", () => ({
  createShipmentAction: (previous: FormState, formData: FormData) =>
    createShipmentAction(previous, formData),
}));

describe("ShipmentCreateForm — a weight that cannot be read", () => {
  it("shows the message at that row's weight field only", async () => {
    createShipmentAction.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { "packageWeightGrams-1": en.formErrors.wholeNumber },
    });
    render(<ShipmentCreateForm orderId="o1" fulfillmentOrderId="ful-9" t={en} />);
    fireEvent.click(screen.getByRole("button", { name: en.shipmentCreateForm.addPackage }));

    fireEvent.click(screen.getByRole("button", { name: en.shipmentCreateForm.submit }));

    expect(await screen.findByText(en.formErrors.wholeNumber)).toBeInTheDocument();
    const [first, second] = screen.getAllByLabelText(en.shipmentCreateForm.weightGramsLabel);
    expect(second).toHaveAttribute("aria-invalid", "true");
    expect(second).toHaveAccessibleDescription(en.formErrors.wholeNumber);
    expect(first).not.toHaveAttribute("aria-invalid");
  });
});
