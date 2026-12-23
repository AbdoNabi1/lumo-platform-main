import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import { formatNumber } from "@/lib/format";
import { DEFAULT_PUBLIC_CHECKOUT_SETTINGS } from "@/lib/checkout-settings-model";
import { readCartCount, readCartWriteStamp } from "@/lib/cart-count";
import type { getInventoryAll as InventoryReader } from "@/lib/runtime-api";

const api = vi.hoisted(() => ({
  getCurrentCart: vi.fn(),
  getProducts: vi.fn(),
  getInventoryAll: vi.fn(),
  change: vi.fn(),
  remove: vi.fn(),
}));
const request = vi.hoisted(() => ({
  session: true,
  preview: false,
  locale: "en" as "en" | "ar",
  limit: null as number | null,
}));
vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: api.getCurrentCart,
  getProducts: api.getProducts,
  getInventoryAll: api.getInventoryAll,
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) =>
      request.session && name === "morbeh-storefront-guest-session"
        ? { value: "session" }
        : undefined,
  }),
}));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => request.locale,
  getPreviewToken: async () => (request.preview ? "preview" : null),
}));
vi.mock("@/lib/checkout-settings", () => ({
  loadCheckoutSettings: async () => ({
    ...DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
    cartLineLimit: request.limit,
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/app/(store)/cart/actions", () => ({
  changeQuantity: api.change,
  removeItem: api.remove,
  clearCart: vi.fn(),
}));
vi.mock("@/app/(store)/checkout/actions", () => ({ startCheckout: vi.fn() }));
const { default: CartPage } = await import("./page");

const line = (id: string | null, quantity: number, productId = "p") => ({
  productId,
  variantId: id,
  sku: id,
  title: "قميص Shirt",
  variantTitle: id,
  quantity,
  unitPriceAmountMinor: 100,
  currency: "USD",
  lineTotalAmountMinor: quantity * 100,
});
const variant = (id: string, sellableWhenOutOfStock = false) => ({
  id,
  sku: id,
  priceAmountMinor: 100,
  currency: "USD",
  selection: null,
  title: id,
  compareAtAmountMinor: null,
  sellableWhenOutOfStock,
});
const cart = (items: (Omit<ReturnType<typeof line>, "title"> & { title: string | null })[]) => ({
  status: 200,
  body: {
    cart: {
      id: "cart",
      status: "active",
      currency: "USD",
      isGuest: true,
      subtotalAmountMinor: 300,
      items,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(request, { session: true, preview: false, locale: "en", limit: null });
  document.cookie = "morbeh_cart_stamp=; Max-Age=0; Path=/";
  document.cookie = "morbeh_cart_count=; Max-Age=0; Path=/";
  api.change.mockResolvedValue({ ok: true });
  api.remove.mockResolvedValue({ ok: true });
  api.getCurrentCart.mockResolvedValue(cart([line("small", 1), line("large", 2)]));
  api.getProducts.mockResolvedValue([
    { id: "p", name: "قميص Shirt", slug: "shirt", variants: [variant("small"), variant("large")] },
  ]);
  api.getInventoryAll.mockResolvedValue([
    { productId: "p", variantId: "small", warehouseId: "w", available: 1 },
    { productId: "p", variantId: "large", warehouseId: "w", available: 3 },
  ]);
});

it("caps each real page stepper by its variant while the other line can increase", async () => {
  render(await CartPage());
  const [small, large] = screen.getAllByRole("listitem");
  expect(api.getInventoryAll).toHaveBeenCalledTimes(1);
  const plusSmall = within(small!).getByRole("button", { name: en.cart.increaseQuantity });
  expect(plusSmall).toBeDisabled();
  expect(within(small!).getByText(en.cart.limit.onlyN.replace("{count}", "1"))).toBeInTheDocument();
  fireEvent.click(plusSmall);
  expect(api.change).not.toHaveBeenCalled();
  fireEvent.click(within(large!).getByRole("button", { name: en.cart.increaseQuantity }));
  await waitFor(() => expect(api.change).toHaveBeenCalledWith("cart", "p", 3, "large"));
});

it("shows a stale server stock refusal on the attempted variant without a success event", async () => {
  let stampAtDispatch = 0;
  api.change
    .mockImplementationOnce(async () => {
      stampAtDispatch = readCartWriteStamp(document.cookie);
      return { ok: false, reason: "limit", available: 2, inCart: 2 };
    })
    .mockResolvedValueOnce({ ok: true });
  const event = vi.fn();
  window.addEventListener("morbeh:cart-count", event);
  try {
    render(await CartPage());
    expect(readCartCount(document.cookie)).toBe(3);
    expect(event).toHaveBeenCalledTimes(1);
    event.mockClear();
    const initialStamp = readCartWriteStamp(document.cookie);
    const [small, large] = screen.getAllByRole("listitem");
    fireEvent.click(within(large!).getByRole("button", { name: en.cart.increaseQuantity }));
    expect(await within(large!).findByRole("alert")).toHaveTextContent(
      en.cart.limit.cantAddMore.replace("{title}", "قميص Shirt"),
    );
    expect(within(large!).getByText("قميص Shirt", { selector: "bdi" })).toBeInTheDocument();
    expect(within(small!).queryByRole("alert")).not.toBeInTheDocument();
    expect(stampAtDispatch).toBeGreaterThan(initialStamp);
    expect(readCartCount(document.cookie)).toBe(3);
    expect(event).not.toHaveBeenCalled();
    fireEvent.click(within(large!).getByRole("button", { name: en.cart.decreaseQuantity }));
    await waitFor(() => expect(event).toHaveBeenCalledTimes(1));
    expect(within(large!).queryByRole("alert")).not.toBeInTheDocument();
    expect(api.change).toHaveBeenLastCalledWith("cart", "p", 1, "large");
  } finally {
    window.removeEventListener("morbeh:cart-count", event);
  }
});

it.each([
  { shop: 1, stock: 2, stockHint: false },
  { shop: 1, stock: 1, stockHint: true },
  { shop: 3, stock: 1, stockHint: true },
])(
  "uses the tighter limit and stock wins a tie: $shop / $stock",
  async ({ shop, stock, stockHint }) => {
    request.limit = shop;
    api.getCurrentCart.mockResolvedValue(cart([line("small", 1)]));
    api.getInventoryAll.mockResolvedValue([
      { productId: "p", variantId: "small", warehouseId: "w", available: stock },
    ]);
    render(await CartPage());
    const row = screen.getByRole("listitem");
    const plus = within(row).getByRole("button", { name: en.cart.increaseQuantity });
    expect(plus).toBeDisabled();
    fireEvent.click(plus);
    expect(api.change).not.toHaveBeenCalled();
    expect(within(row).queryByText(en.cart.limit.onlyN.replace("{count}", "1")) !== null).toBe(
      stockHint,
    );
  },
);

it("allows reduction above a zero stock cap and removal using the original variant identity", async () => {
  api.getCurrentCart.mockResolvedValue(cart([line("small", 3)]));
  api.getInventoryAll.mockResolvedValue([
    { productId: "p", variantId: "small", warehouseId: "w", available: 0 },
  ]);
  render(await CartPage());
  const row = screen.getByRole("listitem");
  expect(within(row).getByRole("status")).toHaveTextContent("قميص Shirt");
  expect(within(row).getByRole("status").querySelector("bdi")).toHaveTextContent("قميص Shirt");
  expect(within(row).getByRole("button", { name: en.cart.increaseQuantity })).toBeDisabled();
  fireEvent.click(within(row).getByRole("button", { name: en.cart.decreaseQuantity }));
  await waitFor(() => expect(api.change).toHaveBeenCalledWith("cart", "p", 2, "small"));
  // Remove stays disabled until the change has settled: a press before that is dropped.
  const remove = within(row).getByRole("button", { name: en.cart.remove });
  await waitFor(() => expect(remove).toBeEnabled());
  fireEvent.click(remove);
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith("cart", "p", "small"));
});

it("uses the sole catalog variant for an opaque legacy line without changing mutation identity", async () => {
  api.getCurrentCart.mockResolvedValue(cart([line(null, 1, "small")]));
  api.getProducts.mockResolvedValue([
    { id: "p", name: "shirt", slug: "shirt", variants: [variant("small")] },
  ]);
  api.getInventoryAll.mockResolvedValue([
    { productId: "p", variantId: "small", warehouseId: "w", available: 1 },
  ]);
  render(await CartPage());
  const row = screen.getByRole("listitem");
  expect(within(row).getByRole("button", { name: en.cart.increaseQuantity })).toBeDisabled();
  fireEvent.click(within(row).getByRole("button", { name: en.cart.remove }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith("cart", "small", undefined));
  expect(api.getProducts).toHaveBeenCalledTimes(1);
});

it.each([
  { laterAvailable: -1, enabled: true },
  { laterAvailable: 0, enabled: false },
])(
  "uses no partial stock cap when later availability is $laterAvailable",
  async ({ laterAvailable, enabled }) => {
    expect.hasAssertions();
    api.getCurrentCart.mockResolvedValue(cart([line("small", 1)]));
    const actual = await vi.importActual<{ getInventoryAll: typeof InventoryReader }>(
      "@/lib/runtime-api",
    );
    api.getInventoryAll.mockImplementationOnce(actual.getInventoryAll);
    const item = {
      id: "i",
      productId: "p",
      variantId: "small",
      warehouseId: "w",
      onHand: 1,
      reserved: 0,
      available: 1,
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ items: [item], pageInfo: { hasNextPage: true, endCursor: "next" } }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [{ ...item, id: "j", productId: "other", available: laterAvailable }],
            pageInfo: { hasNextPage: false, endCursor: null },
          }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(await CartPage());
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const plus = screen.getByRole("button", { name: en.cart.increaseQuantity });
      if (enabled) {
        expect(plus).toBeEnabled();
        fireEvent.click(plus);
        await waitFor(() => expect(api.change).toHaveBeenCalledWith("cart", "p", 2, "small"));
      } else {
        expect(plus).toBeDisabled();
        expect(api.change).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

it.each(["null book", "unknown product"])("does not treat %s as zero", async (kind) => {
  api.getInventoryAll.mockResolvedValue(kind === "null book" ? null : []);
  render(await CartPage());
  const plus = screen.getAllByRole("button", { name: en.cart.increaseQuantity })[0]!;
  expect(plus).toBeEnabled();
  fireEvent.click(plus);
  await waitFor(() => expect(api.change).toHaveBeenCalledWith("cart", "p", 2, "small"));
});

it.each([
  "preview",
  "sessionless",
  "empty",
  "failed",
  "unlimited",
  "unresolved",
  "ambiguous",
  "missing policy",
])("skips inventory for %s", async (kind) => {
  if (kind === "preview") request.preview = true;
  if (kind === "sessionless") request.session = false;
  if (kind === "empty") api.getCurrentCart.mockResolvedValue(cart([]));
  if (kind === "failed") api.getCurrentCart.mockResolvedValue({ status: 503, body: null });
  if (kind === "unlimited")
    api.getProducts.mockResolvedValue([
      { id: "p", variants: [variant("small", true), variant("large", true)] },
    ]);
  if (kind === "unresolved") api.getProducts.mockResolvedValue([]);
  if (kind === "ambiguous") api.getCurrentCart.mockResolvedValue(cart([line(null, 1)]));
  if (kind === "missing policy") {
    api.getCurrentCart.mockResolvedValue(cart([line("small", 1)]));
    const { sellableWhenOutOfStock: _policy, ...missing } = variant("small");
    api.getProducts.mockResolvedValue([{ id: "p", variants: [missing] }]);
  }
  render(await CartPage());
  expect(api.getInventoryAll).not.toHaveBeenCalled();
  if (["unlimited", "unresolved", "ambiguous", "missing policy"].includes(kind)) {
    const plus = screen.getAllByRole("button", { name: en.cart.increaseQuantity })[0]!;
    expect(plus).toBeEnabled();
    fireEvent.click(plus);
    await waitFor(() => expect(api.change).toHaveBeenCalled());
  }
});

it.each([
  { available: 0, inCart: 0, type: "soldOut" as const },
  { available: 2, inCart: 2, type: "cantAddMore" as const },
  { available: 11, inCart: 2, type: "onlyN" as const },
])("localizes structured $type refusal and allows removal", async ({ available, inCart, type }) => {
  request.locale = "ar";
  api.getInventoryAll.mockResolvedValue(null);
  api.change.mockResolvedValue({
    ok: false,
    reason: "limit",
    available,
    inCart,
    message: "untrusted prose",
  });
  render(await CartPage());
  const row = screen.getAllByRole("listitem")[1]!;
  fireEvent.click(within(row).getByRole("button", { name: ar.cart.increaseQuantity }));
  const alert = await within(row).findByRole("alert");
  if (type === "onlyN")
    expect(alert).toHaveTextContent(
      ar.cart.limit.onlyN.replace("{count}", formatNumber("ar", available)),
    );
  else {
    expect(alert).toHaveTextContent(ar.cart.limit[type].replace("{title}", "قميص Shirt"));
    expect(alert.querySelector("bdi")).toHaveTextContent("قميص Shirt");
  }
  expect(alert).not.toHaveTextContent("untrusted prose");
  fireEvent.click(within(row).getByRole("button", { name: ar.cart.remove }));
  await waitFor(() => expect(api.remove).toHaveBeenCalledWith("cart", "p", "large"));
  expect(within(row).queryByRole("alert")).not.toBeInTheDocument();
});

it("keeps the legacy quantity-only shop refusal copy", async () => {
  api.getInventoryAll.mockResolvedValue(null);
  api.change.mockResolvedValue({
    ok: false,
    reason: "limit",
    message: "You can add up to 3 of this item",
  });
  render(await CartPage());
  fireEvent.click(screen.getAllByRole("button", { name: en.cart.increaseQuantity })[1]!);
  expect(await screen.findByRole("alert")).toHaveTextContent(
    en.cart.lineLimit.replace("{limit}", "3"),
  );
});

it("shows the Arabic total-available hint above a positive stock cap while still allowing a reduction", async () => {
  request.locale = "ar";
  api.getCurrentCart.mockResolvedValue(cart([line("small", 12)]));
  api.getInventoryAll.mockResolvedValue([
    { productId: "p", variantId: "small", warehouseId: "w", available: 11 },
  ]);
  render(await CartPage());
  const row = screen.getByRole("listitem");
  expect(within(row).getByRole("status")).toHaveTextContent(
    ar.cart.limit.onlyN.replace("{count}", formatNumber("ar", 11)),
  );
  fireEvent.click(within(row).getByRole("button", { name: ar.cart.increaseQuantity }));
  expect(api.change).not.toHaveBeenCalled();
  fireEvent.click(within(row).getByRole("button", { name: ar.cart.decreaseQuantity }));
  await waitFor(() => expect(api.change).toHaveBeenCalledWith("cart", "p", 11, "small"));
});

it("uses localized unavailable product text instead of an id for a server refusal", async () => {
  request.locale = "ar";
  api.getProducts.mockResolvedValue([]);
  api.getCurrentCart.mockResolvedValue(cart([{ ...line("large", 2, "opaque"), title: null }]));
  api.change.mockResolvedValue({ ok: false, reason: "limit", available: 0, inCart: 0 });
  render(await CartPage());
  fireEvent.click(screen.getByRole("button", { name: ar.cart.increaseQuantity }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(
    ar.cart.limit.soldOut.replace("{title}", ar.cart.productUnavailable),
  );
  expect(alert.querySelector("bdi")).toHaveTextContent(ar.cart.productUnavailable);
  expect(alert).not.toHaveTextContent("opaque");
});

it("keeps the attempted line pending until a delayed refusal and leaves the other line operable", async () => {
  let finish!: (value: { ok: false; reason: "limit"; available: number; inCart: number }) => void;
  api.getInventoryAll.mockResolvedValue(null);
  api.change.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(await CartPage());
  const [small, large] = screen.getAllByRole("listitem");
  fireEvent.click(within(large!).getByRole("button", { name: en.cart.increaseQuantity }));
  expect(within(large!).getByRole("button", { name: en.cart.increaseQuantity })).toBeDisabled();
  expect(within(small!).getByRole("button", { name: en.cart.increaseQuantity })).toBeEnabled();
  finish({ ok: false, reason: "limit", available: 2, inCart: 2 });
  expect(await within(large!).findByRole("alert")).toHaveTextContent(
    en.cart.limit.cantAddMore.replace("{title}", "قميص Shirt"),
  );
  expect(within(large!).getByRole("button", { name: en.cart.increaseQuantity })).toBeEnabled();
});

it.each(["refusal first", "success first"])(
  "overlapping lines retain ownership: %s",
  async (order) => {
    expect.hasAssertions();
    api.getInventoryAll.mockResolvedValue(null);
    let refuse!: (value: { ok: false; reason: "limit"; available: number; inCart: number }) => void;
    let succeed!: (value: { ok: true }) => void;
    api.change
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            refuse = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            succeed = resolve;
          }),
      );
    const event = vi.fn();
    window.addEventListener("morbeh:cart-count", event);
    try {
      render(await CartPage());
      expect(event).toHaveBeenCalledTimes(1);
      expect(readCartCount(document.cookie)).toBe(3);
      event.mockClear();
      const stamp = readCartWriteStamp(document.cookie);
      const [a, b] = screen.getAllByRole("listitem");
      const aPlus = within(a!).getByRole("button", { name: en.cart.increaseQuantity });
      const bPlus = within(b!).getByRole("button", { name: en.cart.increaseQuantity });
      fireEvent.click(aPlus);
      expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(stamp);
      expect(bPlus).toBeEnabled();
      fireEvent.click(bPlus);
      expect(aPlus).toBeDisabled();
      expect(bPlus).toBeDisabled();
      fireEvent.click(aPlus);
      fireEvent.click(bPlus);
      expect(api.change).toHaveBeenCalledTimes(2);
      expect(api.change).toHaveBeenNthCalledWith(1, "cart", "p", 2, "small");
      expect(api.change).toHaveBeenNthCalledWith(2, "cart", "p", 3, "large");
      expect(screen.getByRole("button", { name: en.cart.clearCart })).toBeDisabled();
      expect(screen.getByRole("button", { name: en.cart.proceedToCheckout })).toBeDisabled();
      if (order === "refusal first") {
        await act(async () => refuse({ ok: false, reason: "limit", available: 1, inCart: 1 }));
        expect(within(a!).getByRole("alert")).toHaveTextContent(
          en.cart.limit.cantAddMore.replace("{title}", "قميص Shirt"),
        );
        expect(bPlus).toBeDisabled();
        expect(event).not.toHaveBeenCalled();
        await act(async () => succeed({ ok: true }));
      } else {
        await act(async () => succeed({ ok: true }));
        expect(aPlus).toBeDisabled();
        expect(event).toHaveBeenCalledTimes(1);
        await act(async () => refuse({ ok: false, reason: "limit", available: 1, inCart: 1 }));
      }
      expect(within(a!).getByRole("alert")).toHaveTextContent(
        en.cart.limit.cantAddMore.replace("{title}", "قميص Shirt"),
      );
      expect(event).toHaveBeenCalledTimes(1);
      expect(readCartCount(document.cookie)).toBe(3);
      expect(aPlus).toBeEnabled();
      expect(bPlus).toBeEnabled();
    } finally {
      window.removeEventListener("morbeh:cart-count", event);
    }
  },
);
