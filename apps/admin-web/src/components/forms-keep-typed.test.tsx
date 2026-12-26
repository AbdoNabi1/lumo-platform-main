import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OrderDetailItemDto } from "@/lib/api/orders";
import { en } from "@/messages/en";

const actions = vi.hoisted(() => ({
  reserve: vi.fn(),
  transfer: vi.fn(),
  rule: vi.fn(),
  promotion: vi.fn(),
  evaluate: vi.fn(),
  returns: vi.fn(),
}));
vi.mock("@/app/inventory/actions", () => ({
  reserveStockAction: actions.reserve,
  transferStockAction: actions.transfer,
  releaseReservationAction: vi.fn(),
  commitReservationAction: vi.fn(),
}));
vi.mock("@/app/pricing/actions", () => ({
  activatePriceListAction: vi.fn(),
  changePriceAction: vi.fn(),
  createPriceAction: vi.fn(),
  createPriceListAction: vi.fn(),
  createPricingRuleAction: actions.rule,
  createTaxClassAction: vi.fn(),
  publishPriceAction: vi.fn(),
}));
vi.mock("@/app/promotions/actions", () => ({
  createPromotionAction: actions.promotion,
  evaluatePromotionsAction: actions.evaluate,
}));
vi.mock("@/app/orders/[orderId]/returns/actions", () => ({ createReturnAction: actions.returns }));

const { ReserveStockForm, TransferStockForm } =
  await import("./inventory/inventory-operations-forms");
const { CreatePricingRuleForm } = await import("./pricing/pricing-operations-forms");
const { PromotionCreateForm } = await import("./promotions/promotion-create-form");
const { PromotionEvaluatePanel } = await import("./promotions/promotion-evaluate-panel");
const { ReturnCreateForm } = await import("./orders/return-create-form");

const whole = en.formErrors.wholeNumber;
const i = en.inventoryPage;
const c = en.promotionCreate;
const e = en.promotionEvaluate;
const r = en.returnCreateForm;

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset();
});

const refusal = (field: string) => ({
  status: "error",
  message: en.formErrors.invalid,
  fieldErrors: { [field]: whole },
});

const box = (label: string, index = 0) =>
  screen.getAllByLabelText(label)[index] as HTMLInputElement;
const type = (label: string, value: string, index = 0) =>
  fireEvent.change(box(label, index), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

describe.each([
  ["reserve", ReserveStockForm, actions.reserve, i.reserve],
  ["transfer", TransferStockForm, actions.transfer, i.transfer],
] as const)("the %s form", (_name, Form, action, submit) => {
  it("keeps what was typed after a refusal", async () => {
    action.mockResolvedValue(refusal("quantity"));
    render(<Form t={en} />);
    type(i.productIdLabel, "p-1");
    type(i.quantityLabel, "1,5");

    press(submit);

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(box(i.quantityLabel)).toHaveValue("1,5");
    expect(box(i.productIdLabel)).toHaveValue("p-1");
    expect((action.mock.calls[0]?.[1] as FormData).get("quantity")).toBe("1,5");
  });

  it("is still emptied by a success", async () => {
    action.mockResolvedValue({ status: "success" });
    render(<Form t={en} />);
    type(i.quantityLabel, "5");

    press(submit);

    await waitFor(() => expect(box(i.quantityLabel)).toHaveValue(""));
  });
});

describe("the pricing rule form", () => {
  it("shows a refused priority at its box, and keeps what was typed", async () => {
    actions.rule.mockResolvedValue(refusal("priority"));
    render(<CreatePricingRuleForm t={en} />);
    type(en.pricingPage.ruleValueLabel, "10");
    type(en.pricingPage.rulePriorityLabel, "1e1");

    press(en.pricingPage.create);

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(box(en.pricingPage.rulePriorityLabel)).toHaveAccessibleDescription(whole);
    expect(box(en.pricingPage.rulePriorityLabel)).toHaveValue("1e1");
    expect(box(en.pricingPage.ruleValueLabel)).toHaveValue("10");
  });
});

describe("the promotion create form", () => {
  it.each([
    ["minimumQuantity", c.minimumQuantity],
    ["buyQuantity", c.buyQuantity],
    ["getQuantity", c.getQuantity],
    ["usageLimit", c.usageLimit],
    ["priority", c.priority],
  ])("takes %s as text, shows its refusal there and keeps it", async (field, label) => {
    actions.promotion.mockResolvedValue(refusal(field));
    render(<PromotionCreateForm t={en} />);
    expect(box(label)).toHaveAttribute("type", "text");
    expect(box(label)).toHaveAttribute("inputmode", "numeric");
    type(c.name, "Sale");
    type(label, "1e1");

    press(c.submit);

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(box(label)).toHaveAccessibleDescription(whole);
    expect(box(label)).toHaveValue("1e1");
    expect(box(c.name)).toHaveValue("Sale");
    expect((actions.promotion.mock.calls[0]?.[1] as FormData).get(field)).toBe("1e1");
  });
});

describe("the evaluate panel", () => {
  it("takes a line quantity as text, shows its refusal there and keeps it", async () => {
    actions.evaluate.mockResolvedValue(refusal("lineQuantity-1"));
    render(<PromotionEvaluatePanel t={en} />);
    expect(box(e.lineQuantity)).toHaveAttribute("type", "text");
    expect(box(e.lineQuantity)).toHaveAttribute("inputmode", "numeric");
    type(e.lineQuantity, "1e1", 1);

    press(e.evaluate);

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(box(e.lineQuantity, 1)).toHaveAccessibleDescription(whole);
    expect(box(e.lineQuantity, 0)).not.toHaveAttribute("aria-invalid");
    expect(box(e.lineQuantity, 1)).toHaveValue("1e1");
  });
});

const item = (id: string, quantity: number) =>
  ({ id, name: `Item ${id}`, productId: `product-${id}`, quantity }) as OrderDetailItemDto;

describe("the return form", () => {
  it("takes a quantity as text, shows the refusal in its row and keeps the row", async () => {
    actions.returns.mockResolvedValue(refusal("quantity_b"));
    render(<ReturnCreateForm orderId="o-1" items={[item("a", 2), item("b", 3)]} t={en} />);
    expect(box(r.quantityLabel)).toHaveValue("2");
    expect(box(r.quantityLabel)).toHaveAttribute("type", "text");
    expect(box(r.quantityLabel)).toHaveAttribute("inputmode", "numeric");
    const include = screen.getByRole("checkbox", { name: /Item b/ });
    fireEvent.click(include);
    type(r.quantityLabel, "1,5", 1);
    type(r.reasonCodeLabel, "damaged", 1);

    press(r.submit);

    expect(await screen.findByText(whole)).toBeInTheDocument();
    expect(box(r.quantityLabel, 1)).toHaveAccessibleDescription(whole);
    expect(box(r.quantityLabel, 0)).not.toHaveAttribute("aria-invalid");
    expect(box(r.quantityLabel, 1)).toHaveValue("1,5");
    expect(box(r.reasonCodeLabel, 1)).toHaveValue("damaged");
    expect(include).toBeChecked();
    const posted = actions.returns.mock.calls[0]?.[1] as FormData;
    expect(posted.get("orderedQuantity_b")).toBe("3");
  });
});
