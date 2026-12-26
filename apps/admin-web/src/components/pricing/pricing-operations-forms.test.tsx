import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";

const actions = vi.hoisted(() => ({
  activatePriceListAction: vi.fn(),
  changePriceAction: vi.fn(),
  createPriceAction: vi.fn(),
  createPriceListAction: vi.fn(),
  createPricingRuleAction: vi.fn(),
  createTaxClassAction: vi.fn(),
  publishPriceAction: vi.fn(),
}));
vi.mock("@/app/pricing/actions", () => actions);

const { ChangePriceForm, CreatePriceForm, CreatePricingRuleForm } =
  await import("./pricing-operations-forms");

const whole = en.formErrors.wholeNumber;
const p = en.pricingPage;

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});

const refusal = (field: string): FormState => ({
  status: "error",
  message: en.formErrors.invalid,
  fieldErrors: { [field]: whole },
});

const AMOUNT_FIELDS = [
  ["amountMinor", p.amountMinorLabel],
  ["compareAtMinor", p.compareAtMinorLabel],
  ["costMinor", p.costMinorLabel],
] as const;

describe.each([
  ["CreatePriceForm", CreatePriceForm, actions.createPriceAction, p.create],
  ["ChangePriceForm", ChangePriceForm, actions.changePriceAction, p.save],
])("%s", (_name, Form, action, submit) => {
  it.each(AMOUNT_FIELDS)("shows a refused %s at its field", async (field, label) => {
    action.mockResolvedValue(refusal(field));
    render(<Form t={en} />);

    fireEvent.click(screen.getByRole("button", { name: submit }));

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(whole);
  });
});

describe("CreatePricingRuleForm", () => {
  it("shows a refused value at its field", async () => {
    actions.createPricingRuleAction.mockResolvedValue(refusal("value"));
    render(<CreatePricingRuleForm t={en} />);

    fireEvent.click(screen.getByRole("button", { name: p.create }));

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(screen.getByLabelText(p.ruleValueLabel)).toHaveAccessibleDescription(whole);
  });
});
