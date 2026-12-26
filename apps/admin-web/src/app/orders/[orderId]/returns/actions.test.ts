import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";

const returns = vi.hoisted(() => ({ resolveReturn: vi.fn() }));

vi.mock("@/lib/api/returns", () => returns);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { resolveReturnAction } = await import("./actions");

const idle: FormState = { status: "idle" };

function resolve(amountMinor: string): Promise<FormState> {
  const formData = new FormData();
  const fields = { orderId: "o-1", returnId: "r-1", outcome: "refund", amountMinor };
  for (const [name, value] of Object.entries(fields)) formData.append(name, value);
  return resolveReturnAction(idle, formData);
}

beforeEach(() => {
  returns.resolveReturn.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
});

describe("resolveReturnAction", () => {
  it.each(["10,50", "١٠,٥٠", "10.50"])("refuses %s at the amount field", async (typed) => {
    const state = await resolve(typed);

    expect(state).toMatchObject({
      status: "error",
      fieldErrors: { amountMinor: en.formErrors.wholeNumber },
    });
    expect(returns.resolveReturn).not.toHaveBeenCalled();
  });

  it.each(["1,050", "١٬٠٥٠"])("refunds %s as 1050", async (typed) => {
    await resolve(typed);

    expect(returns.resolveReturn.mock.calls[0]?.[2]).toBe(1050);
  });

  it("still takes a blank amount as none", async () => {
    await resolve("");

    expect(returns.resolveReturn.mock.calls[0]?.[2]).toBeUndefined();
  });
});
