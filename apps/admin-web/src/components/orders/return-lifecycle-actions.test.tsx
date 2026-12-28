import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { en } from "@/messages/en";

const actions = vi.hoisted(() => ({
  acceptReturnItemsAction: vi.fn(),
  advanceReturnAction: vi.fn(),
  decideReturnAction: vi.fn(),
  generateRmaAction: vi.fn(),
  receiveReturnAction: vi.fn(),
  recordInspectionAction: vi.fn(),
  resolveReturnAction: vi.fn(),
}));
vi.mock("@/app/orders/[orderId]/returns/actions", () => actions);
const wake = vi.hoisted(() => vi.fn());
vi.mock("@/components/wake-while-pending", () => ({ WakeWhilePending: wake }));

const { ReturnLifecycleActions } = await import("./return-lifecycle-actions");

const whole = en.formErrors.wholeNumber;

describe("ReturnLifecycleActions — the refund amount", () => {
  it("wakes while the advance action is pending and stops on refusal", async () => {
    let release: (value: {
      status: "error";
      message: string;
      fieldErrors: Record<string, string>;
    }) => void = () => undefined;
    actions.advanceReturnAction.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    render(
      <ReturnLifecycleActions orderId="o-1" returnId="r-1" status="rejected" items={[]} t={en} />,
    );
    wake.mockClear();
    fireEvent.click(screen.getByRole("button", { name: en.returnLifecycle.advance }));
    await waitFor(() => expect(wake).toHaveBeenCalledWith({ pending: true }, undefined));
    await act(async () => release({ status: "error", message: "Refused", fieldErrors: {} }));
    expect(wake).toHaveBeenLastCalledWith({ pending: false }, undefined);
  });
  it("shows a refused amount at its field", async () => {
    actions.resolveReturnAction.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { amountMinor: whole },
    });
    render(
      <ReturnLifecycleActions
        orderId="o-1"
        returnId="r-1"
        status="items_accepted"
        items={[]}
        t={en}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: en.returnLifecycle.resolve }));

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(
      screen.getByLabelText(en.returnLifecycle.resolutionAmountLabel),
    ).toHaveAccessibleDescription(whole);
  });
});
