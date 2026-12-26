import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";

const inventory = vi.hoisted(() => ({
  adjustStock: vi.fn(),
  receiveStock: vi.fn(),
  reserveStock: vi.fn(),
  transferStock: vi.fn(),
}));

vi.mock("@/lib/api/inventory", () => inventory);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { adjustStockAction, receiveStockAction, reserveStockAction, transferStockAction } =
  await import("./actions");
const { en } = await import("@/messages/en");

const idle: FormState = { status: "idle" };

const base = {
  productId: "p1",
  warehouseId: "w1",
  sourceWarehouseId: "w1",
  destinationWarehouseId: "w2",
  reference: "r1",
};

function form(name: string, typed: string): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries({ ...base, [name]: typed }))
    formData.append(key, value);
  return formData;
}

beforeEach(() => {
  for (const write of Object.values(inventory)) {
    write.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  }
});

/** `zero` is what each action did with 0 before this change: only an adjustment accepts it. */
describe.each([
  ["receive", receiveStockAction, "quantity", inventory.receiveStock, "refused"],
  ["adjust", adjustStockAction, "onHand", inventory.adjustStock, "accepted"],
  ["reserve", reserveStockAction, "quantity", inventory.reserveStock, "refused"],
  ["transfer", transferStockAction, "quantity", inventory.transferStock, "refused"],
] as const)("%s: the typed quantity", (_name, action, field, write, zero) => {
  it.each([
    ["1,000", 1000],
    ["١٬٠٠٠", 1000],
    ["1 000", 1000],
    ["١٢", 12],
    [" 12 ", 12],
  ])("sends %j as %i", async (typed, quantity) => {
    const state = await action(idle, form(field, typed));

    expect(state).toEqual({ status: "success" });
    expect(write.mock.calls[0]?.[0]).toMatchObject({ [field]: quantity });
  });

  it.each(["1,5", "١,٥", "10abc", "1.5", "-1,5", "abc"])(
    "refuses %j as not a whole number",
    async (typed) => {
      const state = await action(idle, form(field, typed));

      expect(state.status === "error" && state.fieldErrors).toEqual({
        [field]: en.formErrors.wholeNumber,
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each(["", "-5", "-1,000", "-٥"])(
    "refuses %j with the same message as before",
    async (typed) => {
      const state = await action(idle, form(field, typed));

      expect(state.status === "error" && state.fieldErrors).toEqual({
        [field]: en.formErrors.invalid,
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it(`still has zero ${zero}`, async () => {
    const state = await action(idle, form(field, "0"));

    expect(state.status).toBe(zero === "accepted" ? "success" : "error");
    expect(write).toHaveBeenCalledTimes(zero === "accepted" ? 1 : 0);
  });
});
