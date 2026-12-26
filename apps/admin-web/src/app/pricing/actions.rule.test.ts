import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";

const pricing = vi.hoisted(() => ({ createPricingRule: vi.fn() }));

vi.mock("@/lib/api/pricing", () => pricing);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { createPricingRuleAction } = await import("./actions");

const idle = { status: "idle" } as const;
const { invalid, number, wholeNumber } = en.formErrors;

async function create(fields: Record<string, string>) {
  const formData = new FormData();
  const rule = { type: "percentage", value: "10", priority: "1", ...fields };
  for (const [name, value] of Object.entries(rule)) formData.append(name, value);
  const state = await createPricingRuleAction(idle, formData);
  return state.status === "error" ? state.fieldErrors : undefined;
}

const sent = () => pricing.createPricingRule.mock.calls[0]?.[0] as Record<string, unknown>;

beforeEach(() => {
  pricing.createPricingRule.mockReset().mockResolvedValue({ outcome: "ok", data: { id: "x-1" } });
});

describe("the rule priority", () => {
  it.each(["1e1", "1,5", "10abc", "1.5", "+5"])("refuses %j at the field", async (typed) => {
    expect(await create({ priority: typed })).toEqual({ priority: wholeNumber });
    expect(pricing.createPricingRule).not.toHaveBeenCalled();
  });

  it("refuses a blank one as before", async () => {
    expect(await create({ priority: "" })).toEqual({ priority: invalid });
  });

  it.each([
    ["-3", -3],
    ["0", 0],
    ["1,000", 1000],
    ["١٬٠٠٠", 1000],
  ])("reads %j as %i", async (typed, priority) => {
    await create({ priority: typed });

    expect(sent()["priority"]).toBe(priority);
  });
});

describe("a percentage rule's value", () => {
  it.each(["0x10", "1e1", "Infinity", "10,5", "-5", "abc"])(
    "refuses %j at the field",
    async (typed) => {
      expect(await create({ value: typed })).toEqual({ value: number });
      expect(pricing.createPricingRule).not.toHaveBeenCalled();
    },
  );

  it("refuses a blank one as before", async () => {
    expect(await create({ value: "" })).toEqual({ value: invalid });
  });

  it.each(["12.5", "١٢٫٥"])("reads %j as 12.5", async (typed) => {
    await create({ value: typed });

    expect(sent()["value"]).toBe(12.5);
  });
});
