import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";

const promotions = vi.hoisted(() => ({
  advancePromotion: vi.fn(),
  createPromotion: vi.fn(),
  evaluatePromotions: vi.fn(),
  recordPromotionUsage: vi.fn(),
}));

vi.mock("@/lib/api/promotions", () => promotions);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { createPromotionAction, evaluatePromotionsAction } = await import("./actions");

const idle: FormState = { status: "idle" };
const whole = en.formErrors.wholeNumber;

function form(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) formData.append(name, value);
  return formData;
}

beforeEach(() => {
  for (const fn of Object.values(promotions))
    fn.mockReset().mockResolvedValue({ outcome: "ok", data: { id: "x-1", determinations: [] } });
});

const promotion = {
  name: "Sale",
  ruleType: "automatic",
  scope: "cart",
  rewardType: "fixed_amount",
  targetRefs: "ref-1",
  startsAt: "2026-12-01T10:00",
  priority: "0",
};

describe("createPromotionAction", () => {
  it.each(["minimumSubtotalAmountMinor", "rewardValue"])(
    "refuses 10,50 in %s at the field",
    async (field) => {
      const state = await createPromotionAction(idle, form({ ...promotion, [field]: "10,50" }));

      expect(state).toMatchObject({ status: "error", fieldErrors: { [field]: whole } });
      expect(promotions.createPromotion).not.toHaveBeenCalled();
    },
  );

  it.each(["1,050", "١٬٠٥٠"])("saves %s as 1050", async (typed) => {
    await createPromotionAction(
      idle,
      form({ ...promotion, minimumSubtotalAmountMinor: typed, rewardValue: typed }),
    );

    expect(promotions.createPromotion.mock.calls[0]?.[0]).toMatchObject({
      minimumSubtotalAmountMinor: 1050,
      rewardValue: 1050,
    });
  });

  it("refuses a percentage reward typed with a comma, and still takes 12.5", async () => {
    const percentage = { ...promotion, rewardType: "percentage" };
    const state = await createPromotionAction(idle, form({ ...percentage, rewardValue: "10,5" }));

    expect(state).toMatchObject({
      status: "error",
      fieldErrors: { rewardValue: en.formErrors.invalid },
    });
    expect(promotions.createPromotion).not.toHaveBeenCalled();

    await createPromotionAction(idle, form({ ...percentage, rewardValue: "12.5" }));
    expect(promotions.createPromotion.mock.calls[0]?.[0]).toMatchObject({ rewardValue: 12.5 });
  });
});

describe("evaluatePromotionsAction", () => {
  const cart = {
    customerRef: "c-1",
    subtotalAmountMinor: "1050",
    lineProductRef: "p-1",
    lineCategoryRefs: "",
    lineQuantity: "1",
    lineUnitPriceAmountMinor: "1050",
  };

  it.each([
    ["subtotalAmountMinor", "subtotalAmountMinor"],
    ["lineUnitPriceAmountMinor", "lineUnitPriceAmountMinor-0"],
  ])("refuses 10,50 in %s at the field", async (name, field) => {
    const state = await evaluatePromotionsAction(
      { status: "idle" },
      form({ ...cart, [name]: "10,50" }),
    );

    expect(state).toMatchObject({ status: "error", fieldErrors: { [field]: whole } });
    expect(promotions.evaluatePromotions).not.toHaveBeenCalled();
  });

  it("evaluates 1,050 as 1050", async () => {
    await evaluatePromotionsAction(
      { status: "idle" },
      form({ ...cart, subtotalAmountMinor: "1,050", lineUnitPriceAmountMinor: "١٬٠٥٠" }),
    );

    expect(promotions.evaluatePromotions.mock.calls[0]?.[0]).toMatchObject({
      cart: { subtotalAmountMinor: 1050, lines: [{ unitPriceAmountMinor: 1050 }] },
    });
  });
});
