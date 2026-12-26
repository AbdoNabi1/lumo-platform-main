import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import { ReserveStockForm, TransferStockForm } from "./inventory-operations-forms";

type Action = (previous: FormState, formData: FormData) => Promise<FormState>;
const actions = vi.hoisted(() => ({ reserve: vi.fn<Action>(), transfer: vi.fn<Action>() }));
vi.mock("@/app/inventory/actions", () => ({
  reserveStockAction: actions.reserve,
  transferStockAction: actions.transfer,
  releaseReservationAction: vi.fn(),
  commitReservationAction: vi.fn(),
}));

const t = en.inventoryPage;

beforeEach(() => {
  actions.reserve.mockReset();
  actions.transfer.mockReset();
});

describe.each([
  ["reserve", ReserveStockForm, actions.reserve, t.reserve],
  ["transfer", TransferStockForm, actions.transfer, t.transfer],
] as const)("the %s form", (_name, Form, action, submit) => {
  it("shows the message under the quantity box", async () => {
    action.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { quantity: en.formErrors.wholeNumber },
    });
    render(<Form t={en} />);

    fireEvent.click(screen.getByRole("button", { name: submit }));

    expect(await screen.findByText(en.formErrors.wholeNumber)).toBeInTheDocument();
    const box = screen.getByLabelText(t.quantityLabel);
    expect(box).toHaveAttribute("aria-invalid", "true");
    expect(box).toHaveAccessibleDescription(en.formErrors.wholeNumber);
  });

  it("says nothing there before a refusal", () => {
    render(<Form t={en} />);

    const box = screen.getByLabelText(t.quantityLabel);
    expect(box).not.toHaveAttribute("aria-describedby");
    expect(box).not.toHaveAttribute("aria-invalid");
  });
});
