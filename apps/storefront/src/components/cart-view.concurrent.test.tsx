import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CartActionResult } from "@/app/(store)/cart/actions";
import type { ResolvedCartLine } from "@/lib/cart";
import type { CartSummary } from "@/lib/runtime-api";
import { readCartWriteStamp } from "@/lib/cart-count";
import { en } from "@/messages/en";
import { CartView } from "./cart-view";

const api = vi.hoisted(() => ({ change: vi.fn(), remove: vi.fn(), clear: vi.fn() }));
vi.mock("@/app/(store)/cart/actions", () => ({
  changeQuantity: api.change,
  removeItem: api.remove,
  clearCart: api.clear,
}));
vi.mock("@/app/(store)/checkout/actions", () => ({ startCheckout: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
const cart = (id: string): CartSummary => ({
  id,
  status: "active",
  currency: "USD",
  isGuest: true,
  items: [],
  subtotalAmountMinor: 100,
});
const line = (variantId: string): ResolvedCartLine => ({
  productId: "p",
  variantId,
  variantTitle: variantId,
  name: "Shirt",
  slug: "shirt",
  quantity: 2,
  unitPriceAmountMinor: 100,
  currency: "USD",
  lineTotalAmountMinor: 200,
  imageUrl: null,
});
const lines = [line("a"), line("b")];
const deferred = () => {
  let resolve!: (result: CartActionResult) => void;
  const promise = new Promise<CartActionResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const refusal = (available: number, inCart: number): CartActionResult => ({
  ok: false,
  reason: "limit",
  available,
  inCart,
});
const row = (index: number) => screen.getAllByRole("listitem")[index]!;
const plus = (index: number) =>
  within(row(index)).getByRole("button", { name: en.cart.increaseQuantity });
const remove = (index: number) => within(row(index)).getByRole("button", { name: en.cart.remove });
const view = (id = "c", items = lines) => (
  <CartView cart={cart(id)} lines={items} t={en} locale="en" />
);
beforeEach(() => {
  vi.resetAllMocks();
  document.cookie = "morbeh_cart_stamp=; Max-Age=0; Path=/";
  api.change.mockResolvedValue({ ok: true });
  api.remove.mockResolvedValue({ ok: true });
  api.clear.mockResolvedValue({ ok: true });
});

it("retains both refusals until the owning line succeeds or is removed", async () => {
  expect.hasAssertions();
  const a = deferred(),
    b = deferred();
  api.change.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  render(view());
  fireEvent.click(plus(0));
  fireEvent.click(plus(1));
  await act(async () => a.resolve(refusal(0, 2)));
  expect(within(row(0)).getByRole("alert")).toHaveTextContent(
    en.cart.limit.soldOut.replace("{title}", "Shirt"),
  );
  expect(plus(1)).toBeDisabled();
  await act(async () => b.resolve(refusal(3, 2)));
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
  expect(within(row(1)).getByRole("alert")).toHaveTextContent(
    en.cart.limit.onlyN.replace("{count}", "3"),
  );
  fireEvent.click(plus(1));
  await act(async () => {});
  expect(within(row(1)).queryByRole("alert")).not.toBeInTheDocument();
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
  fireEvent.click(remove(0));
  await act(async () => {});
  expect(within(row(0)).queryByRole("alert")).not.toBeInTheDocument();
});

it("guards synchronous duplicate quantity and remove requests and owns both pending states", async () => {
  expect.hasAssertions();
  const a = deferred(),
    b = deferred();
  api.change.mockReturnValueOnce(a.promise);
  api.remove.mockReturnValueOnce(b.promise);
  render(view());
  const aPlus = plus(0),
    aRemove = remove(0),
    bRemove = remove(1);
  act(() => {
    fireEvent.click(aPlus);
    fireEvent.click(aPlus);
    fireEvent.click(aRemove);
  });
  expect(api.change).toHaveBeenCalledTimes(1);
  expect(api.remove).not.toHaveBeenCalled();
  const stamp = readCartWriteStamp(document.cookie);
  fireEvent.click(aRemove);
  expect(readCartWriteStamp(document.cookie)).toBe(stamp);
  fireEvent.click(bRemove);
  expect(api.remove).toHaveBeenCalledTimes(1);
  expect(aPlus).toBeDisabled();
  expect(bRemove).toBeDisabled();
  expect(within(row(1)).getByText("…")).toBeInTheDocument();
  await act(async () => a.resolve(refusal(0, 2)));
  expect(bRemove).toBeDisabled();
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
  await act(async () => b.resolve({ ok: true }));
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
});

it("ignores a late refusal after retirement and reintroduction of the same key", async () => {
  expect.hasAssertions();
  const old = deferred();
  api.change.mockReturnValueOnce(old.promise);
  const { rerender } = render(view());
  fireEvent.click(plus(0));
  rerender(view("c", [lines[1]!]));
  rerender(view());
  expect(plus(0)).toBeEnabled();
  await act(async () => old.resolve(refusal(0, 2)));
  expect(within(row(0)).queryByRole("alert")).not.toBeInTheDocument();
  expect(plus(0)).toBeEnabled();
});

it("ignores a previous cart's late refusal even when the new cart has the same keys", async () => {
  expect.hasAssertions();
  const old = deferred();
  api.change.mockReturnValueOnce(old.promise);
  const { rerender } = render(view());
  fireEvent.click(plus(0));
  rerender(view("d"));
  expect(plus(0)).toBeEnabled();
  await act(async () => old.resolve(refusal(0, 2)));
  expect(within(row(0)).queryByRole("alert")).not.toBeInTheDocument();
  expect(plus(0)).toBeEnabled();
});

it("notifies a successful removal even when its line retired before the response", async () => {
  expect.hasAssertions();
  const pending = deferred();
  api.remove.mockReturnValueOnce(pending.promise);
  const event = vi.fn();
  window.addEventListener("morbeh:cart-count", event);
  try {
    const { rerender } = render(view());
    fireEvent.click(remove(0));
    rerender(view("c", [lines[1]!]));
    await act(async () => pending.resolve({ ok: true }));
    expect(event).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  } finally {
    window.removeEventListener("morbeh:cart-count", event);
  }
});

it("clears retired feedback and all feedback on a successful clear", async () => {
  expect.hasAssertions();
  const pendingClear = deferred();
  api.clear.mockReturnValueOnce(pendingClear.promise);
  api.change.mockResolvedValue(refusal(0, 2));
  const { rerender } = render(view());
  fireEvent.click(plus(0));
  await within(row(0)).findByRole("alert");
  // The refusal shows before its transition ends. A `rerender` in that gap can suspend inside its own un-awaited `act`,
  // and React drops it: the line would never leave the page. So each one is awaited, and seen.
  await act(async () => rerender(view("c", [lines[1]!])));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  await act(async () => rerender(view()));
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(within(row(0)).queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(plus(0));
  await within(row(0)).findByRole("alert");
  fireEvent.click(plus(1));
  await within(row(1)).findByRole("alert");
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
  expect(within(row(1)).getByRole("alert")).toBeInTheDocument();
  const clear = screen.getByRole("button", { name: en.cart.clearCart });
  expect(api.clear).not.toHaveBeenCalled();
  await waitFor(() => expect(clear).toBeEnabled());
  expect(api.clear).not.toHaveBeenCalled();
  fireEvent.click(clear);
  expect(api.clear).toHaveBeenCalledTimes(1);
  expect(api.clear).toHaveBeenCalledWith("c");
  expect(clear).toBeDisabled();
  expect(within(row(0)).getByRole("alert")).toBeInTheDocument();
  expect(within(row(1)).getByRole("alert")).toBeInTheDocument();
  fireEvent.click(clear);
  expect(api.clear).toHaveBeenCalledTimes(1);
  await act(async () => pendingClear.resolve({ ok: true }));
  await waitFor(() => expect(clear).toBeEnabled());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(plus(0)).toBeEnabled();
  expect(plus(1)).toBeEnabled();
  expect(api.clear).toHaveBeenCalledTimes(1);
});

it("cart replacement immediately clears prior feedback and permits the same line key", async () => {
  expect.hasAssertions();
  api.change.mockResolvedValueOnce(refusal(0, 2));
  const { rerender } = render(view());
  fireEvent.click(plus(0));
  await within(row(0)).findByRole("alert");
  await act(async () => rerender(view("d")));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(plus(0)).toBeEnabled();
  fireEvent.click(plus(0));
  await act(async () => {});
  expect(api.change).toHaveBeenLastCalledWith("d", "p", 3, "a");
});

it("a retired operation cannot settle a new operation on the reintroduced key", async () => {
  expect.hasAssertions();
  const old = deferred(),
    current = deferred();
  api.change.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise);
  const { rerender } = render(view());
  fireEvent.click(plus(0));
  rerender(view("c", [lines[1]!]));
  rerender(view());
  fireEvent.click(plus(0));
  expect(api.change).toHaveBeenCalledTimes(2);
  await act(async () => old.resolve(refusal(0, 2)));
  expect(plus(0)).toBeDisabled();
  expect(within(row(0)).queryByRole("alert")).not.toBeInTheDocument();
  await act(async () => current.resolve(refusal(3, 2)));
  expect(plus(0)).toBeEnabled();
  expect(within(row(0)).getByRole("alert")).toHaveTextContent(
    en.cart.limit.onlyN.replace("{count}", "3"),
  );
});
