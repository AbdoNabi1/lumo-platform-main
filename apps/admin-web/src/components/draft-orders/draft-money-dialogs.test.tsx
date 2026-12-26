import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";

const actions = vi.hoisted(() => ({ draftShippingRatesAction: vi.fn() }));
vi.mock("@/app/draft-orders/actions", () => actions);

const { DraftDiscountDialog } = await import("./draft-discount-dialog");
const { DraftShippingDialog } = await import("./draft-shipping-dialog");

const d = en.draftOrders.editor.discountDialog;
const s = en.draftOrders.editor.shippingDialog;
const amount = en.formErrors.amount;
const onApply = vi.fn();

beforeEach(() => onApply.mockReset());

const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("a single group in a 3-decimal currency", () => {
  it("is refused with a message at the discount field", () => {
    render(
      <DraftDiscountDialog
        current={null}
        currency="KWD"
        onApply={onApply}
        onClose={() => undefined}
        t={en}
      />,
    );
    type(d.value, "1,250");

    expect(screen.getByLabelText(d.value)).toHaveAccessibleDescription(amount);
    expect(screen.getByRole("button", { name: d.apply })).toBeDisabled();
  });
});

describe("the draft discount percentage", () => {
  const openAtPercentage = () =>
    render(
      <DraftDiscountDialog
        current={{ valueType: "percentage", value: 10, reason: "" }}
        currency="EGP"
        onApply={onApply}
        onClose={() => undefined}
        t={en}
      />,
    );
  const input = () => screen.getByLabelText(d.value);

  it.each(["5,5", "٥,٥", "5.5"])("refuses %s with a message at the field", (typed) => {
    openAtPercentage();
    type(d.value, typed);

    expect(input()).toHaveAttribute("aria-invalid", "true");
    expect(input()).toHaveAccessibleDescription(en.formErrors.wholeNumber);
    expect(screen.getByRole("button", { name: d.apply })).toBeDisabled();
  });

  it.each([
    ["55", 55],
    ["٥٥", 55],
  ])("still applies %s as %i percent, with no message", (typed, value) => {
    openAtPercentage();
    type(d.value, typed);

    expect(screen.queryByText(en.formErrors.wholeNumber)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: d.apply }));
    expect(onApply).toHaveBeenCalledWith({ valueType: "percentage", value, reason: "" });
  });
});

describe.each([
  [
    "discount",
    () => {
      render(
        <DraftDiscountDialog
          current={null}
          currency="EGP"
          onApply={onApply}
          onClose={() => undefined}
          t={en}
        />,
      );
      return { label: d.value, apply: d.apply };
    },
    (minor: number) => ({ valueType: "fixed", value: minor, reason: "" }),
  ],
  [
    "custom shipping",
    () => {
      render(
        <DraftShippingDialog
          current={{ kind: "custom", title: "Courier", amountMinor: 0 }}
          currency="EGP"
          saveFirst={() => Promise.resolve(null)}
          onApply={onApply}
          onClose={() => undefined}
          t={en}
          locale="en"
        />,
      );
      return { label: s.price, apply: s.apply };
    },
    (minor: number) => ({ kind: "custom", title: "Courier", amountMinor: minor }),
  ],
])("the draft %s dialog", (_name, open, applied) => {
  it.each(["10,50", "١٠,٥٠", "1,2"])("refuses %s with a message at the field", (typed) => {
    const { label, apply } = open();
    type(label, typed);

    const input = screen.getByLabelText(label);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription(amount);
    expect(screen.getByRole("button", { name: apply })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: apply }));
    expect(onApply).not.toHaveBeenCalled();
  });

  it.each([
    ["1,250.75", 125075],
    ["١٬٢٥٠٫٥", 125050],
  ])("still applies %s as %i, with no message", (typed, minor) => {
    const { label, apply } = open();
    type(label, typed);

    expect(screen.queryByText(amount)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: apply }));
    expect(onApply).toHaveBeenCalledWith(applied(minor));
  });

  it("says nothing about an empty box", () => {
    const { label } = open();
    type(label, "");

    expect(screen.queryByText(amount)).toBeNull();
  });
});
