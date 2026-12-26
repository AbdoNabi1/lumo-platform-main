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
const { invalid, number, wholeNumber } = en.formErrors;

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
  rewardType: "percentage",
  rewardValue: "10",
  targetRefs: "ref-1",
  startsAt: "2026-12-01T10:00",
  priority: "0",
};

async function create(fields: Record<string, string>) {
  const state = await createPromotionAction(idle, form({ ...promotion, ...fields }));
  return state?.status === "error" ? state.fieldErrors : undefined;
}

const sent = () => promotions.createPromotion.mock.calls[0]?.[0] as Record<string, unknown>;

describe.each(["minimumQuantity", "buyQuantity", "getQuantity", "usageLimit"])("%s", (field) => {
  it.each(["1e1", "1,5", "10abc", "3.5", "0x10", "-1"])(
    "refuses %j at the field",
    async (typed) => {
      expect(await create({ [field]: typed })).toEqual({ [field]: wholeNumber });
      expect(promotions.createPromotion).not.toHaveBeenCalled();
    },
  );

  it.each(["1,000", "١٬٠٠٠"])("reads %s as 1000", async (typed) => {
    await create({ [field]: typed });

    expect(sent()[field]).toBe(1000);
  });

  it("is not set when blank", async () => {
    await create({ [field]: "  " });

    expect(sent()[field]).toBeUndefined();
  });

  // The box had `min={1}` and the API takes positive integers only.
  it("refuses 0 at the field", async () => {
    expect(await create({ [field]: "0" })).toEqual({ [field]: invalid });
    expect(promotions.createPromotion).not.toHaveBeenCalled();
  });
});

describe("priority", () => {
  it.each(["1e1", "1,5", "10abc", "+5"])("refuses %j at the field", async (typed) => {
    expect(await create({ priority: typed })).toEqual({ priority: wholeNumber });
    expect(promotions.createPromotion).not.toHaveBeenCalled();
  });

  it("refuses a blank one as before", async () => {
    expect(await create({ priority: "" })).toEqual({ priority: invalid });
  });

  it.each([
    ["-3", -3],
    ["0", 0],
    ["1,000", 1000],
    ["-1,000", -1000],
  ])("reads %j as %i", async (typed, priority) => {
    await create({ priority: typed });

    expect(sent()["priority"]).toBe(priority);
  });
});

describe("a percentage reward", () => {
  it.each(["0x10", "1e1", "Infinity", "10,5", "-5", "abc"])(
    "refuses %j at the field",
    async (typed) => {
      expect(await create({ rewardValue: typed })).toEqual({ rewardValue: number });
      expect(promotions.createPromotion).not.toHaveBeenCalled();
    },
  );

  it.each(["12.5", "١٢٫٥", " 12.5 "])("reads %j as 12.5", async (typed) => {
    await create({ rewardValue: typed });

    expect(sent()["rewardValue"]).toBe(12.5);
  });
});

describe("the evaluated line quantity", () => {
  const cart = {
    customerRef: "c-1",
    subtotalAmountMinor: "1050",
    lineProductRef: "p-1",
    lineCategoryRefs: "",
    lineUnitPriceAmountMinor: "1050",
  };
  const evaluate = (lineQuantity: string) =>
    evaluatePromotionsAction({ status: "idle" }, form({ ...cart, lineQuantity }));

  it.each(["1e1", "1,5", "10abc", "-1"])("refuses %j at the field", async (typed) => {
    expect(await evaluate(typed)).toMatchObject({
      status: "error",
      fieldErrors: { "lineQuantity-0": wholeNumber },
    });
    expect(promotions.evaluatePromotions).not.toHaveBeenCalled();
  });

  it.each(["", "0"])("refuses %j at the field", async (typed) => {
    expect(await evaluate(typed)).toMatchObject({
      status: "error",
      fieldErrors: { "lineQuantity-0": invalid },
    });
    expect(promotions.evaluatePromotions).not.toHaveBeenCalled();
  });

  it("reads 1,000 as 1000", async () => {
    await evaluate("1,000");

    expect(promotions.evaluatePromotions.mock.calls[0]?.[0]).toMatchObject({
      cart: { lines: [{ quantity: 1000 }] },
    });
  });
});
