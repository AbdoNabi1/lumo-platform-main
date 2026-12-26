import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const returns = vi.hoisted(() => ({ createReturn: vi.fn() }));
const next = vi.hoisted(() => ({ locale: "en" }));

vi.mock("@/lib/api/returns", () => returns);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => ({ value: next.locale }) }),
}));

const { createReturnAction } = await import("./actions");

const idle: FormState = { status: "idle" };
const { invalid, wholeNumber } = en.formErrors;

/** One row per `[id, typed quantity, ordered quantity]`. */
async function create(...rows: readonly (readonly [string, string, string])[]) {
  const formData = new FormData();
  formData.append("orderRef", "o-1");
  for (const [id, quantity, ordered] of rows) {
    formData.append("includeItem", id);
    formData.append(`productRef_${id}`, `product-${id}`);
    formData.append(`quantity_${id}`, quantity);
    formData.append(`orderedQuantity_${id}`, ordered);
    formData.append(`reasonCode_${id}`, "damaged");
  }
  const state = await createReturnAction(idle, formData);
  return state.status === "error" ? state.fieldErrors : undefined;
}

beforeEach(() => {
  next.locale = "en";
  returns.createReturn.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
});

describe("createReturnAction: the quantity of a row", () => {
  it.each(["1e1", "1,5", "10abc", "1.5", "-1"])("refuses %j in its row", async (typed) => {
    expect(await create(["a", typed, "20"])).toEqual({ quantity_a: wholeNumber });
    expect(returns.createReturn).not.toHaveBeenCalled();
  });

  it.each(["", "0"])("refuses %j in its row", async (typed) => {
    const message =
      typed === "" ? invalid : en.returnCreateForm.quantityRange.replace("{max}", "20");

    expect(await create(["a", typed, "20"])).toEqual({ quantity_a: message });
    expect(returns.createReturn).not.toHaveBeenCalled();
  });

  // Only the box's `max` held this: the API does not compare with the order.
  it("refuses more than was ordered, in the page's language", async () => {
    next.locale = "ar";

    expect(await create(["a", "3", "2"])).toEqual({
      quantity_a: ar.returnCreateForm.quantityRange.replace("{max}", "2"),
    });
    expect(returns.createReturn).not.toHaveBeenCalled();
  });

  it("marks only the row that is wrong", async () => {
    expect(await create(["a", "1", "2"], ["b", "1e1", "2"])).toEqual({ quantity_b: wholeNumber });
    expect(returns.createReturn).not.toHaveBeenCalled();
  });

  it.each([
    ["1,000", 1000],
    ["١٬٠٠٠", 1000],
    ["2", 2],
  ])("reads %j as %i, up to what was ordered", async (typed, quantity) => {
    await create(["a", typed, String(quantity)]);

    expect(returns.createReturn.mock.calls[0]?.[0]).toMatchObject({ items: [{ quantity }] });
  });
});
