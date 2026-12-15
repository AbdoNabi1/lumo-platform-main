import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentCart = vi.fn();
const addCartItem = vi.fn();
const changeCartItemQuantity = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: (...args: unknown[]) => getCurrentCart(...args),
  createCart: vi.fn(),
  addCartItem: (...args: unknown[]) => addCartItem(...args),
  getPublicStore: async () => ({ name: "Lumo", currency: "EGP" }),
  getInventory: async () => [],
  getPrices: async () => [],
  changeCartItemQuantity: (...args: unknown[]) => changeCartItemQuantity(...args),
  clearCart: vi.fn(),
  removeCartItem: vi.fn(),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => ({ value: "guest-1" }),
    set: vi.fn(),
  }),
}));

const actions = await import("./actions");

const LIMIT_422 = {
  status: 422,
  body: {
    code: "VALIDATION",
    message: "Validation failed",
    retryable: false,
    fields: [{ field: "quantity", message: "You can add up to 3 of this item" }],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  getCurrentCart.mockResolvedValue({
    status: 200,
    body: { cart: { id: "cart-1", currency: "EGP" } },
  });
});

describe("structured stock refusals", () => {
  const stock = {
    status: 422,
    body: {
      code: "VALIDATION",
      message: "Cart limit exceeded",
      retryable: false,
      fields: [
        {
          field: "quantity",
          message: "Only 3 available",
          code: "INSUFFICIENT_STOCK",
          available: 3,
          inCart: 1,
        },
      ],
    },
  };

  it("exposes stock on an actual add refusal", async () => {
    addCartItem.mockResolvedValue(stock);
    expect(await actions.addToCart("p1", 1, "v1")).toEqual({
      ok: false,
      reason: "limit",
      message: "Only 3 available",
      available: 3,
      inCart: 1,
    });
  });

  it("accepts zero and rejects malformed numeric data without exposing the message", async () => {
    for (const [available, inCart, expected] of [
      [0, 0, { ok: false, reason: "limit", message: "Only 3 available", available: 0, inCart: 0 }],
      [-1, 0, { ok: false, reason: "limit" }],
      [1.5, 0, { ok: false, reason: "limit" }],
      [3, Number.MAX_SAFE_INTEGER + 1, { ok: false, reason: "limit" }],
      [3, "1", { ok: false, reason: "limit" }],
    ] as const) {
      addCartItem.mockResolvedValue({
        ...stock,
        body: { ...stock.body, fields: [{ ...stock.body.fields[0], available, inCart }] },
      });
      expect(await actions.addToCart("p1", 1, "v1")).toEqual(expected);
    }
  });

  it("does not take stock data from the top level or a different field", async () => {
    addCartItem.mockResolvedValue({
      status: 422,
      body: {
        code: "INSUFFICIENT_STOCK",
        available: 3,
        inCart: 1,
        fields: [
          { field: "quantity", message: "You can add up to 5 of this item" },
          { field: "other", code: "INSUFFICIENT_STOCK", available: 3, inCart: 1 },
        ],
      },
    });
    expect(await actions.addToCart("p1", 1, "v1")).toEqual({
      ok: false,
      reason: "limit",
      message: "You can add up to 5 of this item",
    });
  });

  it("exposes stock on an actual quantity refusal", async () => {
    changeCartItemQuantity.mockResolvedValue(stock);
    expect(await actions.changeQuantity("cart-1", "p1", 4, "v1")).toEqual({
      ok: false,
      reason: "limit",
      message: "Only 3 available",
      available: 3,
      inCart: 1,
    });
  });
});

describe("the shop's add-to-cart limit", () => {
  it("changing a line above the limit says so with the server's sentence, and refreshes nothing", async () => {
    changeCartItemQuantity.mockResolvedValue(LIMIT_422);
    expect(await actions.changeQuantity("cart-1", "p1", 4)).toEqual({
      ok: false,
      reason: "limit",
      message: "You can add up to 3 of this item",
    });
  });

  it("adding past the limit is 'limit', not 'unavailable'", async () => {
    addCartItem.mockResolvedValue(LIMIT_422);
    expect(await actions.addToCart("p1", 1, undefined, true)).toEqual({
      ok: false,
      reason: "limit",
      message: "You can add up to 3 of this item",
    });
  });

  it("any other 422 stays as it was (unavailable on add, network on change)", async () => {
    addCartItem.mockResolvedValue({ status: 422, body: { code: "VALIDATION", fields: [] } });
    expect(await actions.addToCart("p1", 1, undefined, true)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    changeCartItemQuantity.mockResolvedValue({ status: 422, body: null });
    expect(await actions.changeQuantity("cart-1", "p1", 4)).toEqual({
      ok: false,
      reason: "network",
    });
  });
});
