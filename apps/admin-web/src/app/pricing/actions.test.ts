import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";

const pricing = vi.hoisted(() => ({
  createPriceList: vi.fn(),
  activatePriceList: vi.fn(),
  createPrice: vi.fn(),
  changePrice: vi.fn(),
  publishPrice: vi.fn(),
  createTaxClass: vi.fn(),
  createPricingRule: vi.fn(),
}));

vi.mock("@/lib/api/pricing", () => pricing);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { changePriceAction, createPriceAction, createPricingRuleAction } = await import("./actions");

const idle: FormState = { status: "idle" };
const whole = en.formErrors.wholeNumber;

function form(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [name, value] of Object.entries(fields)) formData.append(name, value);
  return formData;
}

beforeEach(() => {
  for (const fn of Object.values(pricing))
    fn.mockReset().mockResolvedValue({ outcome: "ok", data: { id: "x-1" } });
});

const price = { priceListId: "l-1", priceId: "p-1", productId: "pr-1", currency: "EGP" };
const amounts = { amountMinor: "1050", compareAtMinor: "", costMinor: "" };

describe.each([
  ["createPriceAction", createPriceAction, () => pricing.createPrice],
  ["changePriceAction", changePriceAction, () => pricing.changePrice],
])("%s", (_name, action, write) => {
  describe.each(["amountMinor", "compareAtMinor", "costMinor"])("%s", (field) => {
    it.each(["10,50", "١٠,٥٠", "10.50"])("refuses %s at the field", async (typed) => {
      const state = await action(idle, form({ ...price, ...amounts, [field]: typed }));

      expect(state).toMatchObject({ status: "error", fieldErrors: { [field]: whole } });
      expect(write()).not.toHaveBeenCalled();
    });
  });

  it.each(["1,050", "١٬٠٥٠"])("saves %s as 1050", async (typed) => {
    await action(
      idle,
      form({ ...price, amountMinor: typed, compareAtMinor: typed, costMinor: typed }),
    );

    expect(write()).toHaveBeenCalledTimes(1);
    expect(write().mock.calls[0]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ amountMinor: 1050, compareAtMinor: 1050, costMinor: 1050 }),
      ]),
    );
  });
});

describe("createPricingRuleAction", () => {
  it.each(["10,50", "10.50"])("refuses a fixed amount of %s at the field", async (typed) => {
    const state = await createPricingRuleAction(
      idle,
      form({ type: "fixed_amount", value: typed, priority: "1" }),
    );

    expect(state).toMatchObject({ status: "error", fieldErrors: { value: whole } });
    expect(pricing.createPricingRule).not.toHaveBeenCalled();
  });

  it("saves a fixed amount of 1,050 as 1050, and a percentage of 12.5 as typed", async () => {
    await createPricingRuleAction(
      idle,
      form({ type: "fixed_amount", value: "1,050", priority: "1" }),
    );
    await createPricingRuleAction(idle, form({ type: "percentage", value: "12.5", priority: "1" }));

    expect(pricing.createPricingRule.mock.calls.map((call) => call[0].value)).toEqual([1050, 12.5]);
  });

  it("refuses a percentage typed with a comma instead of cutting it", async () => {
    const state = await createPricingRuleAction(
      idle,
      form({ type: "percentage", value: "10,5", priority: "1" }),
    );

    expect(state).toMatchObject({ status: "error", fieldErrors: { value: en.formErrors.invalid } });
    expect(pricing.createPricingRule).not.toHaveBeenCalled();
  });
});
