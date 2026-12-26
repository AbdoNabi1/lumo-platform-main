import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";

const actions = vi.hoisted(() => ({
  createPromotionAction: vi.fn(),
  evaluatePromotionsAction: vi.fn(),
}));
vi.mock("@/app/promotions/actions", () => actions);

const { PromotionCreateForm } = await import("./promotion-create-form");
const { PromotionEvaluatePanel } = await import("./promotion-evaluate-panel");

const whole = en.formErrors.wholeNumber;
const c = en.promotionCreate;
const e = en.promotionEvaluate;

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});

const refusal = (field: string) => ({
  status: "error",
  message: en.formErrors.invalid,
  fieldErrors: { [field]: whole },
});

describe("PromotionCreateForm", () => {
  // A number input can drop the comma before the server ever sees it: 10,50 would arrive as 1050.
  it.each([c.minimumSubtotalAmountMinor, c.rewardValue])("posts %s as typed", (label) => {
    render(<PromotionCreateForm t={en} />);

    expect(screen.getByLabelText(label)).toHaveAttribute("type", "text");
  });

  it.each([
    ["minimumSubtotalAmountMinor", c.minimumSubtotalAmountMinor],
    ["rewardValue", c.rewardValue],
  ])("shows a refused %s at its field", async (field, label) => {
    actions.createPromotionAction.mockResolvedValue(refusal(field));
    render(<PromotionCreateForm t={en} />);

    fireEvent.click(screen.getByRole("button", { name: c.submit }));

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(screen.getByLabelText(label)).toHaveAccessibleDescription(whole);
  });
});

describe("PromotionEvaluatePanel", () => {
  it("posts its amounts as typed", () => {
    render(<PromotionEvaluatePanel t={en} />);

    expect(screen.getByLabelText(e.subtotalAmountMinor)).toHaveAttribute("type", "text");
    for (const input of screen.getAllByLabelText(e.lineUnitPriceAmountMinor)) {
      expect(input).toHaveAttribute("type", "text");
    }
  });

  it.each([
    ["subtotalAmountMinor", e.subtotalAmountMinor],
    ["lineUnitPriceAmountMinor-0", e.lineUnitPriceAmountMinor],
  ])("shows a refused %s at its field", async (field, label) => {
    actions.evaluatePromotionsAction.mockResolvedValue(refusal(field));
    render(<PromotionEvaluatePanel t={en} />);

    fireEvent.click(screen.getByRole("button", { name: e.evaluate }));

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(screen.getAllByLabelText(label)[0]).toHaveAccessibleDescription(whole);
  });
});
