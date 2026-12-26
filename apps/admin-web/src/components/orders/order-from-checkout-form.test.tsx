import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import { OrderFromCheckoutForm } from "./order-from-checkout-form";

const createOrderFromCheckoutAction =
  vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>();
vi.mock("@/app/orders/actions", () => ({
  createOrderFromCheckoutAction: (previous: FormState, formData: FormData) =>
    createOrderFromCheckoutAction(previous, formData),
}));

beforeEach(() => {
  createOrderFromCheckoutAction.mockReset();
});

describe("OrderFromCheckoutForm", () => {
  it("renders both billing and shipping address blocks", () => {
    render(<OrderFromCheckoutForm t={en} />);
    expect(screen.getAllByLabelText(en.orderAddressForm.line1)).toHaveLength(2);
    expect(screen.getByText(en.orderFromCheckout.billingAddress)).toBeInTheDocument();
    expect(screen.getByText(en.orderFromCheckout.shippingAddress)).toBeInTheDocument();
  });

  it("renders a checkoutRef field alongside customerRef and currency", () => {
    render(<OrderFromCheckoutForm t={en} />);
    expect(screen.getByLabelText(en.orderFromCheckout.checkoutRef)).toBeInTheDocument();
    expect(screen.getByLabelText(en.orderFromCheckout.customerRef)).toBeInTheDocument();
    expect(screen.getByLabelText(en.orderFromCheckout.currency)).toBeInTheDocument();
  });

  it("disables the submit button while the action is pending", async () => {
    let resolveAction: (value: FormState) => void = () => {};
    createOrderFromCheckoutAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAction = resolve;
        }),
    );
    render(<OrderFromCheckoutForm t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.orderFromCheckout.submit }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: en.orderFromCheckout.submitting })).toBeDisabled(),
    );

    resolveAction({ status: "success" });
  });
});

describe("OrderFromCheckoutForm — a quantity that cannot be read", () => {
  it("shows the message at that quantity field", async () => {
    createOrderFromCheckoutAction.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { "itemQuantity-0": en.formErrors.wholeNumber },
    });
    render(<OrderFromCheckoutForm t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.orderFromCheckout.submit }));

    expect(await screen.findByText(en.formErrors.wholeNumber)).toBeInTheDocument();
    expect(screen.getByLabelText(en.orderLineItemForm.quantity)).toHaveAccessibleDescription(
      en.formErrors.wholeNumber,
    );
  });
});

describe("OrderFromCheckoutForm — a unit price typed with a decimal comma", () => {
  it("shows the message at that price field", async () => {
    createOrderFromCheckoutAction.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { "itemUnitPriceAmountMinor-0": en.formErrors.wholeNumber },
    });
    render(<OrderFromCheckoutForm t={en} />);

    fireEvent.click(screen.getByRole("button", { name: en.orderFromCheckout.submit }));

    expect(await screen.findByText(en.formErrors.wholeNumber)).toBeInTheDocument();
    expect(screen.getByLabelText(en.orderLineItemForm.unitPrice)).toHaveAccessibleDescription(
      en.formErrors.wholeNumber,
    );
  });
});
