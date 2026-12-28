import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { FormState, StockLineResult } from "@/lib/api/mutation";
import type { ProductDetailDto, ProductVariantDto } from "@/lib/api/products";
import type { StockView } from "@/lib/products/stock";
import { ProductEditor } from "./product-editor";

/**
 * The editor's stock quantities across a Save (wave 3a-1): only what was touched is posted, a
 * save says it saved, a refused quantity stays typed with its error on its own input, and the
 * state follows the server without a remount.
 */

type Action = (previous: FormState, formData: FormData) => Promise<FormState>;
const saveProductAction = vi.fn<Action>();
const createProductAction = vi.fn<Action>();
const duplicateProductAction = vi.fn<Action>();
const updateVariantDetailsAction = vi.fn<Action>();
const removeProductVariantAction = vi.fn<Action>();
const setVariantImageAction = vi.fn<Action>();

vi.mock("@/app/products/actions", () => ({
  saveProductAction: (previous: FormState, formData: FormData) =>
    saveProductAction(previous, formData),
  createProductAction: (previous: FormState, formData: FormData) =>
    createProductAction(previous, formData),
  duplicateProductAction: (previous: FormState, formData: FormData) =>
    duplicateProductAction(previous, formData),
  updateVariantDetailsAction: (previous: FormState, formData: FormData) =>
    updateVariantDetailsAction(previous, formData),
  removeProductVariantAction: (previous: FormState, formData: FormData) =>
    removeProductVariantAction(previous, formData),
  setVariantImageAction: (previous: FormState, formData: FormData) =>
    setVariantImageAction(previous, formData),
}));

const t = en.productEditor;

const variant = (overrides: Partial<ProductVariantDto> = {}): ProductVariantDto => ({
  id: "v1",
  sku: "SKU-1",
  priceAmountMinor: 15050,
  currency: "EGP",
  selection: null,
  compareAtAmountMinor: null,
  costAmountMinor: null,
  barcode: null,
  weightGrams: null,
  requiresShipping: true,
  taxable: true,
  tracksInventory: true,
  inventoryPolicy: "deny",
  ...overrides,
});

const single: ProductDetailDto = {
  id: "p1",
  sku: "P-ABC123",
  name: "Plush Bear",
  slug: "plush-bear",
  status: "draft",
  scheduledAt: null,
  brandId: null,
  categoryIds: [],
  options: [],
  seoTitle: null,
  seoDescription: null,
  description: "Soft and cuddly",
  productType: null,
  tags: [],
  mediaAssetIds: [],
  variants: [variant()],
};

const sizes = (values: readonly string[], overrides: Partial<ProductVariantDto> = {}) =>
  ({
    ...single,
    options: [{ name: "Size", values: [...values] }],
    variants: values.map((value, index) =>
      variant({
        id: `v${index + 1}`,
        sku: `SKU-${value}`,
        selection: { Size: value },
        ...overrides,
      }),
    ),
  }) satisfies ProductDetailDto;

/** S is v1, M is v2, whatever order the options list them in. */
const multi = sizes(["S", "M"]);
const multiReordered: ProductDetailDto = {
  ...multi,
  options: [{ name: "Size", values: ["M", "S"] }],
};

const level = (available: number) => ({ onHand: available, reserved: 0, available });

const stockOf = (v1: number, v2?: number): StockView => ({
  locations: [{ id: "w1", name: "Shop" }],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: { w1: { v1: level(v1), ...(v2 === undefined ? {} : { v2: level(v2) }) } },
});

const twoLocations: StockView = {
  locations: [
    { id: "w1", name: "Shop" },
    { id: "w2", name: "Warehouse" },
  ],
  defaultLocationId: "w1",
  readOnlyReason: null,
  byLocation: {
    w1: { v1: level(5), v2: level(6) },
    w2: { v1: level(50), v2: level(60) },
  },
};

const noLocation: StockView = {
  locations: [],
  defaultLocationId: null,
  readOnlyReason: null,
  byLocation: {},
};

type EditorProps = Parameters<typeof ProductEditor>[0];

const baseProps = {
  brands: [],
  categories: [],
  defaultCurrency: "EGP",
  weightUnit: "kg" as const,
  t: en,
  locale: "en",
  storefrontUrl: null,
  slots: {},
} as const;

function renderEditor(
  product: ProductDetailDto,
  stock: StockView,
  mode: "edit" | "create" = "edit",
) {
  const props = (p: ProductDetailDto | null, s: StockView): EditorProps => ({
    ...baseProps,
    mode,
    product: p,
    stock: s,
  });
  const view = render(<ProductEditor {...props(mode === "edit" ? product : null, stock)} />);
  return {
    ...view,
    /** The server refreshed the page: same editor, new props. */
    refresh: (p: ProductDetailDto, s: StockView) =>
      view.rerender(<ProductEditor {...props(mode === "edit" ? p : null, s)} />),
  };
}

const save = () => screen.getByRole("button", { name: t.save });
/** The page compares its fields in the next task: Save is on just after the change. */
const rename = async (name: string) => {
  fireEvent.change(screen.getByLabelText(t.title), { target: { value: name } });
  await waitFor(() => expect(save()).toBeEnabled());
};
const lastPosted = () => saveProductAction.mock.calls.at(-1)![1];
/**
 * Waits until the editor has APPLIED the last answer, not just drawn it. The editor records what an
 * answer said about each quantity attempt (the key and text still in doubt) in a passive effect after
 * the answer's render; Save is enabled and the alert is on screen at that render, BEFORE the effect
 * has run, and a test that clicks Save in that gap sends a fresh key instead of the retained one.
 * `findBy*` / `waitFor` resolve off the render (MutationObserver) and drain with a `setTimeout(0)`,
 * which can fire before React's own `setImmediate` flush under load — that was the CI-only flake.
 * `act` always yields one more `setImmediate` queued AFTER React's pending effects task, so awaiting
 * it runs those effects first, deterministically (no sleep, no longer timeout).
 */
const answerApplied = () => act(() => Promise.resolve());
/**
 * Waits until the `calls`-th Save has been ANSWERED and drawn: the editor is no longer pending
 * ("Saving…") and the answer has rendered, then lets the effects of that render run. `calledTimes`
 * alone is satisfied while the action is still in flight, and an enabled Save is satisfied before
 * the pending label has drawn; under a slow (coverage) run a test that clicks Save in either gap
 * finds "Saving…" instead of Save. The action's own result is awaited inside `act`, so this has no
 * timeout of its own to tune.
 */
async function answered(calls: number) {
  await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(calls));
  const result = saveProductAction.mock.results[calls - 1]!.value as Promise<FormState>;
  await act(async () => {
    await result.catch(() => undefined);
  });
  await screen.findByRole("button", { name: t.save });
  await answerApplied();
}
const quantityNames = (data: FormData) =>
  Array.from(data.keys()).filter((name) => /^(available(-.+)?|row-\d+-available)$/.test(name));
/** The Edit button of one variant's row (the options editor has an Edit button of its own). */
const editButton = (variantId: string) =>
  document.querySelector<HTMLButtonElement>(`[data-edit-variant="${variantId}"]`)!;
const rowInput = (title: string) => screen.getByLabelText(`${t.available}: ${title}`);

const savedLine = (overrides: Partial<StockLineResult> = {}): StockLineResult => ({
  field: "available-w1",
  variantId: "v1",
  rowKey: null,
  locationId: "w1",
  value: 5,
  outcome: "saved",
  available: 5,
  ...overrides,
});

beforeEach(() => {
  for (const action of [
    saveProductAction,
    createProductAction,
    duplicateProductAction,
    updateVariantDetailsAction,
    removeProductVariantAction,
    setVariantImageAction,
  ]) {
    action.mockReset().mockResolvedValue({ status: "success" });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ProductEditor saved status (T4)", () => {
  it("says Saved after a successful save, and stops saying it with the next edit", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(5));
    expect(screen.getByRole("status")).toHaveTextContent("");

    await rename("Plush Bear XL");
    fireEvent.click(save());
    await answered(1);

    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved));

    await rename("Plush Bear XXL");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(""));
  });

  it("does not say Saved after a refused save", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({ status: "error", message: "No.", fieldErrors: {} });
    renderEditor(single, stockOf(5));

    await rename("Plush Bear XL");
    fireEvent.click(save());
    await answered(1);

    expect(await screen.findByRole("alert")).toHaveTextContent("No.");
    expect(screen.getByRole("status")).toHaveTextContent("");
  });
});

describe("ProductEditor posts only the quantities that were touched (R14)", () => {
  it("starts a new stock attempt after a definitive refusal", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValueOnce({
      status: "error",
      message: "Refused",
      fieldErrors: {},
      stock: [savedLine({ value: 7, outcome: "refused", available: undefined })],
    });
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await screen.findByRole("alert");
    await answerApplied();
    await waitFor(() =>
      expect(screen.getByLabelText(`${t.quantity}: Shop`)).not.toHaveAttribute("readonly"),
    );
    const first = lastPosted();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    expect(lastPosted().get("stock-key-available-w1")).not.toBe(
      first.get("stock-key-available-w1"),
    );
  });
  it("keeps the stock request after the action response is lost", async () => {
    expect.hasAssertions();
    saveProductAction.mockRejectedValueOnce(new Error("network"));
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await screen.findByRole("alert");
    const first = lastPosted();
    await waitFor(() =>
      expect(screen.getByLabelText(`${t.quantity}: Shop`)).toHaveAttribute("readonly"),
    );
    await answerApplied();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
    expect(lastPosted().get("available-w1")).toBe("7");
  });
  it("keeps the submitted quantity and key when an ambiguous line is retried", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValueOnce({
      status: "error",
      message: "Unknown",
      fieldErrors: {},
      stock: [savedLine({ value: 7, outcome: "refused", unresolved: true, available: undefined })],
    });
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await screen.findByRole("alert");
    await waitFor(() =>
      expect(screen.getByLabelText(`${t.quantity}: Shop`)).toHaveAttribute("readonly"),
    );
    await answerApplied();
    const first = lastPosted();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
    expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
    expect(lastPosted().get("available-w1")).toBe("7");
  });
  describe("an unresolved quantity attempt survives a retry that never settles it (I7)", () => {
    const inShop = () => screen.getByLabelText(`${t.quantity}: Shop`);
    const unknownLine = savedLine({
      value: 7,
      outcome: "refused",
      unresolved: true,
      available: undefined,
    });
    /** Types 7, Saves into an unclear reply, and waits until the input is locked and Save is back. */
    async function sendUnclear() {
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Unknown",
        fieldErrors: {},
        stock: [unknownLine],
      });
      renderEditor(single, stockOf(0));
      fireEvent.change(inShop(), { target: { value: "7" } });
      fireEvent.click(save());
      await answered(1);
      await screen.findByRole("alert");
      await waitFor(() => expect(inShop()).toHaveAttribute("readonly"));
      await waitFor(() => expect(save()).toBeEnabled());
      return lastPosted();
    }
    async function retryAndSettle(calls: number) {
      fireEvent.click(save());
      await answered(calls);
      await waitFor(() => expect(save()).toBeEnabled());
    }
    const sameAttempt = (first: FormData) => {
      expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
      expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
      expect(lastPosted().get("available-w1")).toBe("7");
    };

    it("keeps the lock and key when the retry is refused before the stock was reached", async () => {
      expect.hasAssertions();
      const first = await sendUnclear();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Still unclear",
        fieldErrors: {},
        stock: [unknownLine],
      });
      await retryAndSettle(2);
      sameAttempt(first);
      expect(inShop()).toHaveAttribute("readonly");
      await retryAndSettle(3);
      sameAttempt(first);
    });

    it("keeps the lock and key when an earlier step stopped the retry (not attempted)", async () => {
      expect.hasAssertions();
      const first = await sendUnclear();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Handle taken",
        fieldErrors: {},
        stock: [savedLine({ value: 7, outcome: "notAttempted", available: undefined })],
      });
      await rename("Plush Bear XL");
      await retryAndSettle(2);
      expect(inShop()).toHaveAttribute("readonly");
      await retryAndSettle(3);
      sameAttempt(first);
    });

    it("keeps the lock and key when the retry failed validation and returned no stock line", async () => {
      expect.hasAssertions();
      const first = await sendUnclear();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Check the form",
        fieldErrors: { title: "Required" },
        stock: undefined,
      });
      await retryAndSettle(2);
      expect(inShop()).toHaveAttribute("readonly");
      await retryAndSettle(3);
      sameAttempt(first);
    });

    it("renews the key only after a definitive rollback of the retry", async () => {
      expect.hasAssertions();
      const first = await sendUnclear();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Refused",
        fieldErrors: {},
        stock: [savedLine({ value: 7, outcome: "refused", available: undefined })],
      });
      await retryAndSettle(2);
      await waitFor(() => expect(inShop()).not.toHaveAttribute("readonly"));
      fireEvent.change(inShop(), { target: { value: "8" } });
      await retryAndSettle(3);
      expect(lastPosted().get("stock-key-available-w1")).not.toBe(
        first.get("stock-key-available-w1"),
      );
      expect(lastPosted().get("stock-retry-available-w1")).toBeNull();
      expect(lastPosted().get("available-w1")).toBe("8");
    });
  });

  describe("a draft and its retained attempt move together to the registered location (I7)", () => {
    const lone = () => screen.getByLabelText(t.quantity);
    const inShop = () => screen.getByLabelText(`${t.quantity}: ${t.shopLocation}`);
    const registered: StockView = {
      locations: [{ id: "w1", name: t.shopLocation }],
      defaultLocationId: "w1",
      readOnlyReason: null,
      byLocation: { w1: { v1: level(0) } },
    };
    const stoppedAtShop = (extra: Partial<StockLineResult> = {}): FormState => ({
      status: "error",
      message: "Handle taken",
      fieldErrors: {},
      stock: [
        savedLine({
          field: "available",
          locationId: "w1",
          value: 7,
          outcome: "notAttempted",
          available: undefined,
          ...extra,
        }),
      ],
    });
    async function settle(calls: number) {
      await answered(calls);
      await waitFor(() => expect(save()).toBeEnabled());
    }
    /** The first send of the lone quantity is lost; the draft and its token stay unqualified. */
    async function loseFirstReply() {
      saveProductAction.mockRejectedValueOnce(new Error("network"));
      const view = renderEditor(single, noLocation);
      fireEvent.change(lone(), { target: { value: "7" } });
      fireEvent.click(save());
      await settle(1);
      await waitFor(() => expect(lone()).toHaveAttribute("readonly"));
      return { view, first: lastPosted() };
    }

    it("replays the original token and request through notAttempted at the new location", async () => {
      expect.hasAssertions();
      const { view, first } = await loseFirstReply();
      expect(first.get("available")).toBe("7");

      // an earlier step stops the retry; the answer names W1 for the stock line (not attempted)
      saveProductAction.mockResolvedValueOnce(stoppedAtShop());
      await rename("Plush Bear XL");
      fireEvent.click(save());
      await settle(2);
      expect(lastPosted().get("stock-key-available")).toBe(first.get("stock-key-available"));
      expect(lastPosted().get("stock-retry-available")).toBe("1");

      // the page still draws the unqualified input: its (migrated) draft must not be dropped
      saveProductAction.mockResolvedValueOnce(stoppedAtShop());
      fireEvent.click(save());
      await settle(3);
      expect(lastPosted().get("available")).toBe("7");
      expect(lastPosted().get("stock-key-available")).toBe(first.get("stock-key-available"));
      expect(lastPosted().get("stock-retry-available")).toBe("1");

      // the refreshed page shows W1: the qualified input carries the same draft and token
      view.refresh(single, registered);
      await waitFor(() => expect(inShop()).toHaveValue("7"));
      expect(inShop()).toHaveAttribute("readonly");
      fireEvent.click(save());
      await settle(4);
      expect(lastPosted().get("available-w1")).toBe("7");
      expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available"));
      expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
    });

    it("keeps the original token when the registered location is named by a refused line", async () => {
      expect.hasAssertions();
      const { view, first } = await loseFirstReply();
      saveProductAction.mockResolvedValueOnce(
        stoppedAtShop({ outcome: "refused", unresolved: true }),
      );
      await rename("Plush Bear XL");
      fireEvent.click(save());
      await settle(2);

      view.refresh(single, registered);
      await waitFor(() => expect(inShop()).toHaveValue("7"));
      fireEvent.click(save());
      await settle(3);
      expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available"));
      expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
    });

    it("starts a new attempt once the migrated line is saved", async () => {
      expect.hasAssertions();
      const { view, first } = await loseFirstReply();
      saveProductAction.mockResolvedValueOnce({
        status: "success",
        stock: [savedLine({ field: "available", locationId: "w1", value: 7, available: 7 })],
      });
      fireEvent.click(save());
      // The saved quantity leaves nothing unsaved, so Save stays off: "Saved" is the settled signal.
      await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved));
      await answerApplied();
      expect(lastPosted().get("stock-key-available")).toBe(first.get("stock-key-available"));

      view.refresh(single, { ...registered, byLocation: { w1: { v1: level(7) } } });
      await waitFor(() => expect(inShop()).not.toHaveAttribute("readonly"));
      fireEvent.change(inShop(), { target: { value: "9" } });
      fireEvent.click(save());
      await settle(3);
      expect(lastPosted().get("stock-key-available-w1")).not.toBe(first.get("stock-key-available"));
      expect(lastPosted().get("stock-retry-available-w1")).toBeNull();
    });
  });

  describe("a validation failure keeps no stale quantity (R1)", () => {
    const inShop = () => screen.getByLabelText(`${t.quantity}: Shop`);
    async function settle(calls: number) {
      await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(calls));
      await waitFor(() => expect(save()).toBeEnabled());
      await answerApplied();
    }

    it("submits a corrected quantity after an invalid one was rejected", async () => {
      expect.hasAssertions();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Check the form",
        fieldErrors: { "available-w1": "Invalid" },
      });
      renderEditor(single, stockOf(0));
      fireEvent.change(inShop(), { target: { value: "abc" } });
      fireEvent.click(save());
      await settle(1);
      const first = lastPosted();
      expect(first.get("available-w1")).toBe("abc");
      expect(inShop()).not.toHaveAttribute("readonly");

      fireEvent.change(inShop(), { target: { value: "7" } });
      fireEvent.click(save());
      await settle(2);
      expect(lastPosted().get("available-w1")).toBe("7");
      expect(lastPosted().get("stock-key-available-w1")).not.toBe(
        first.get("stock-key-available-w1"),
      );
      expect(lastPosted().get("stock-retry-available-w1")).toBeNull();
    });

    it("posts the newly typed quantity after an unrelated validation failure", async () => {
      expect.hasAssertions();
      saveProductAction.mockResolvedValueOnce({
        status: "error",
        message: "Check the form",
        fieldErrors: { title: "Required" },
      });
      renderEditor(single, stockOf(0));
      fireEvent.change(inShop(), { target: { value: "7" } });
      await rename("");
      fireEvent.click(save());
      await settle(1);
      expect(lastPosted().get("available-w1")).toBe("7");

      await rename("Plush Bear XL");
      fireEvent.change(inShop(), { target: { value: "9" } });
      fireEvent.click(save());
      await settle(2);
      expect(lastPosted().get("available-w1")).toBe("9");
      expect(lastPosted().get("stock-retry-available-w1")).toBeNull();
    });
  });

  it("a typed single quantity is posted with tracking (T1)", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(0));

    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "5" } });
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(lastPosted().get("available-w1")).toBe("5");
    expect(lastPosted().get("tracksInventory")).toBe("on");
  });

  it("Arabic-Indic digits typed are shown and posted as ASCII", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(0));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "٥" } });
    expect(input).toHaveValue("5");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(lastPosted().get("available-w1")).toBe("5");
  });

  it("single: loaded at 5, the server moves to 9, a title-only save posts no quantity", async () => {
    expect.hasAssertions();
    const view = renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);
    expect(input).toHaveValue("5");

    view.refresh(single, stockOf(9));
    // Untouched, so it follows the server instead of holding the number it was loaded with.
    expect(input).toHaveValue("9");
    await rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    expect(lastPosted().get("title")).toBe("Plush Bear XL");
  });

  it("rows: loaded at 5, the server moves to 9, a title-only save posts no quantity", async () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    expect(rowInput("S")).toHaveValue("5");

    view.refresh(multi, stockOf(9, 6));
    expect(rowInput("S")).toHaveValue("9");
    await rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    // Everything that is not a quantity still goes: keys, prices, the chosen location.
    expect(lastPosted().get("row-0-key")).toBe("Size=S");
    expect(lastPosted().get("row-1-key")).toBe("Size=M");
    expect(lastPosted().get("row-0-price")).toBe("150.50");
    expect(lastPosted().get("stockLocationId")).toBe("w1");
  });

  it("rows: touching one quantity posts exactly that one", async () => {
    expect.hasAssertions();
    renderEditor(multi, stockOf(5, 6));

    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["row-0-available"]);
    expect(lastPosted().get("row-0-available")).toBe("7");
  });

  it("typing a quantity back to where it started untouches it", async () => {
    expect.hasAssertions();
    renderEditor(multi, stockOf(5, 6));

    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.change(rowInput("S"), { target: { value: "5" } });
    await rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
  });

  it("changing the location posts no other location's quantity, and each keeps its own draft", async () => {
    expect.hasAssertions();
    renderEditor(multi, twoLocations);
    fireEvent.change(rowInput("S"), { target: { value: "7" } });

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w2" } });
    expect(rowInput("S")).toHaveValue("50");
    await rename("Plush Bear XL");
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
    expect(lastPosted().get("stockLocationId")).toBe("w2");

    fireEvent.change(screen.getByLabelText(t.location), { target: { value: "w1" } });
    expect(rowInput("S")).toHaveValue("7");
  });

  it("a touched row keeps its own target when the options are reordered", async () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    fireEvent.change(rowInput("M"), { target: { value: "8" } });

    view.refresh(multiReordered, stockOf(5, 6));
    expect(rowInput("M")).toHaveValue("8");
    expect(rowInput("M")).toHaveAttribute("name", "row-0-available");
    // The retained quantity is an unsaved change: Save is on without any other edit.
    expect(save()).toBeEnabled();
    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["row-0-available"]);
    expect(lastPosted().get("row-0-key")).toBe("Size=M");
    expect(lastPosted().get("row-0-available")).toBe("8");
  });

  it("create mode posts the opening quantity as typed and leaves a blank one alone", async () => {
    expect.hasAssertions();
    const view = renderEditor(single, noLocation, "create");

    fireEvent.change(screen.getByLabelText(t.title), { target: { value: "New thing" } });
    fireEvent.change(screen.getByLabelText(t.price), { target: { value: "10" } });
    await waitFor(() => expect(screen.getByRole("button", { name: t.create })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: t.create }));
    await waitFor(() => expect(createProductAction).toHaveBeenCalledTimes(1));
    expect(createProductAction.mock.calls[0]![1].get("available")).toBe("");
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    view.unmount();
    renderEditor(single, noLocation, "create");
    fireEvent.change(screen.getByLabelText(t.title), { target: { value: "Another thing" } });
    fireEvent.change(screen.getByLabelText(t.price), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText(t.quantity), { target: { value: "4" } });
    await waitFor(() => expect(screen.getByRole("button", { name: t.create })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: t.create }));
    await waitFor(() => expect(createProductAction).toHaveBeenCalledTimes(2), { timeout: 5000 });
    expect(createProductAction.mock.calls[1]![1].get("available")).toBe("4");
  });
});

describe("ProductEditor quantity results across a refresh", () => {
  it("a refused quantity stays typed, shows its error on the input and takes focus; a saved one follows the server", async () => {
    expect.hasAssertions();
    const refused: StockLineResult = {
      field: "row-0-available",
      variantId: "v1",
      rowKey: "Size=S",
      locationId: "w1",
      value: 7,
      outcome: "refused",
    };
    saveProductAction.mockResolvedValue({
      status: "error",
      message: `${t.partiallySaved} ${t.stockSaveFailed}`,
      fieldErrors: { "row-0-available": t.stockSaveFailed },
      stock: [
        refused,
        savedLine({
          field: "row-1-available",
          variantId: "v2",
          rowKey: "Size=M",
          value: 9,
          available: 9,
        }),
      ],
    });
    const view = renderEditor(multi, stockOf(5, 6));
    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.change(rowInput("M"), { target: { value: "9" } });

    fireEvent.click(save());

    await waitFor(() => expect(rowInput("S")).toHaveFocus(), { timeout: 5000 });
    expect(rowInput("S")).toHaveValue("7");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed)).toBeInTheDocument();
    // The write that went through is settled; the other row has no error.
    expect(rowInput("M")).not.toHaveAttribute("aria-invalid");

    // The page refreshes with what the server holds now: the saved row follows it, the refused
    // one keeps what was typed and its message.
    view.refresh(multi, stockOf(5, 9));
    expect(rowInput("M")).toHaveValue("9");
    expect(rowInput("S")).toHaveValue("7");
    expect(screen.getByText(t.stockSaveFailed)).toBeInTheDocument();
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
  });

  it("the refused single quantity keeps its draft and focus", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "error",
      message: t.stockSaveFailed,
      fieldErrors: { "available-w1": t.stockSaveFailed },
      stock: [savedLine({ value: 12, outcome: "refused" })],
    });
    renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "12" } });
    fireEvent.click(save());

    await waitFor(() => expect(input).toHaveFocus(), { timeout: 5000 });
    expect(input).toHaveValue("12");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(within(input.parentElement!).getByText(t.stockSaveFailed)).toBeInTheDocument();
  });

  it("a saved quantity stops being a draft: it follows the server afterwards (T5)", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({ status: "success", stock: [savedLine()] });
    const view = renderEditor(single, stockOf(2));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.change(input, { target: { value: "5" } });
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    // Stock moved again elsewhere: nothing typed is left over to hold the page at 5.
    view.refresh(single, stockOf(3));
    expect(input).toHaveValue("3");
  });

  it("shows the quantity of the location a save registered, not a blank input (T6)", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "success",
      stock: [savedLine({ field: "available", locationId: "w9", value: 4, available: 4 })],
    });
    const view = renderEditor(single, noLocation);
    const lone = screen.getByLabelText(t.quantity);
    expect(lone).toHaveAttribute("name", "available");
    expect(lone).toHaveValue("0");

    fireEvent.change(lone, { target: { value: "4" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(t.saved), {
      timeout: 5000,
    });

    view.refresh(single, {
      locations: [{ id: "w9", name: t.shopLocation }],
      defaultLocationId: "w9",
      readOnlyReason: null,
      byLocation: { w9: { v1: level(4) } },
    });
    const registered = screen.getByLabelText(`${t.quantity}: ${t.shopLocation}`);
    expect(registered).toHaveAttribute("name", "available-w9");
    expect(registered).toHaveValue("4");
  });

  it("keeps a lone quantity that was refused after its location was registered", async () => {
    expect.hasAssertions();
    saveProductAction.mockResolvedValue({
      status: "error",
      message: t.stockSaveFailed,
      fieldErrors: { available: t.stockSaveFailed },
      stock: [savedLine({ field: "available", locationId: "w9", value: 4, outcome: "refused" })],
    });
    const view = renderEditor(single, noLocation);
    fireEvent.change(screen.getByLabelText(t.quantity), { target: { value: "4" } });
    fireEvent.click(save());
    await screen.findByRole("alert", {}, { timeout: 5000 });

    view.refresh(single, {
      locations: [{ id: "w9", name: t.shopLocation }],
      defaultLocationId: "w9",
      readOnlyReason: null,
      byLocation: {},
    });

    const registered = screen.getByLabelText(`${t.quantity}: ${t.shopLocation}`);
    expect(registered).toHaveValue("4");
    expect(registered).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(registered).toHaveFocus());
  });

  it("does not remount the variants table when only stock changes", () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    const table = screen.getByRole("table");
    const input = rowInput("S");

    view.refresh(multi, stockOf(8, 6));

    expect(screen.getByRole("table")).toBe(table);
    expect(rowInput("S")).toBe(input);
    expect(input).toHaveValue("8");
  });
});

describe("ProductEditor tracking off with a typed quantity (T7)", () => {
  it("warns that the typed quantity won't be saved, and only while it is typed", () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(5));
    const input = screen.getByLabelText(`${t.quantity}: Shop`);

    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    expect(screen.queryByText(t.stockNotTrackedWarning)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    fireEvent.change(input, { target: { value: "8" } });
    fireEvent.click(screen.getByRole("switch", { name: t.inventoryTracked }));
    expect(screen.getByText(t.stockNotTrackedWarning)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: "5" } });
    expect(screen.queryByText(t.stockNotTrackedWarning)).not.toBeInTheDocument();
  });
});

describe("VariantDialog tracking turned on (R16)", () => {
  const untracked = sizes(["S", "M"], { tracksInventory: false });
  const tracked = sizes(["S", "M"]);

  async function openDialogOfS() {
    fireEvent.click(editButton("v1"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: t.inventoryTracked }));
    return dialog;
  }

  it("saves the attributes only, then points at the row's real quantity input", async () => {
    expect.hasAssertions();
    const view = renderEditor(untracked, stockOf(0, 0));
    expect(screen.queryByLabelText(`${t.available}: S`)).not.toBeInTheDocument();

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(updateVariantDetailsAction.mock.calls[0]![1].get("tracksInventory")).toBe("on");
    expect(quantityNames(updateVariantDetailsAction.mock.calls[0]![1])).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Nothing says a quantity can be entered until the page shows the variant as tracked.
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();

    view.refresh(tracked, stockOf(0, 0));

    const input = await screen.findByLabelText(`${t.available}: S`);
    expect(input).toHaveAttribute("name", "row-0-available");
    expect(input).toHaveValue("0");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByText(t.trackingOnQuantityHint)).toBeInTheDocument();
    // The dialog changed attributes only: no stock write and no page save.
    expect(saveProductAction).not.toHaveBeenCalled();
  });

  it("keeps the dialog and the switch after a refused save, claims nothing, and resubmits tracking", async () => {
    expect.hasAssertions();
    updateVariantDetailsAction.mockResolvedValueOnce({
      status: "error",
      message: "Not now.",
      fieldErrors: {},
    });
    const view = renderEditor(untracked, stockOf(0, 0));

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Not now.");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByRole("switch", { name: t.inventoryTracked })).toBeChecked();
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(2));
    expect(updateVariantDetailsAction.mock.calls[1]![1].get("tracksInventory")).toBe("on");

    // The page re-reads only AFTER the answer to the save (the server action answers, then the
    // page is revalidated), so the refresh waits for the second answer to be applied: the dialog
    // closes on success. Refreshing as soon as the action was merely CALLED put the new props into
    // a render that raced the still-pending dialog action: on a loaded CI runner that render
    // suspended ("A component suspended inside an `act` scope") and the page kept the open dialog
    // and no quantity input at all, so the focus wait below only ever saw "Unable to find a label".
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();

    view.refresh(tracked, stockOf(0, 0));
    const input = await screen.findByLabelText(`${t.available}: S`);
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByText(t.trackingOnQuantityHint)).toBeInTheDocument();
    expect(saveProductAction).not.toHaveBeenCalled();
  });

  it("says the stock could not be read, and rests focus on the row's Edit button", async () => {
    expect.hasAssertions();
    const unreadable: StockView = {
      locations: [],
      defaultLocationId: null,
      readOnlyReason: "unavailable",
      byLocation: {},
    };
    const view = renderEditor(untracked, unreadable);

    const dialog = await openDialogOfS();
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    view.refresh(tracked, unreadable);

    await waitFor(() => expect(editButton("v1")).toHaveFocus());
    // The table's own note and the page's hint both say it.
    expect(screen.getAllByText(t.stockUnavailable).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText(t.trackingOnQuantityHint)).not.toBeInTheDocument();
  });

  it("submits the dialog through a prevented submit, not a native form action", async () => {
    expect.hasAssertions();
    renderEditor(untracked, stockOf(0, 0));
    const dialog = await openDialogOfS();
    const form = dialog.querySelector("form")!;

    // React handles the event at its root, so the document sees it after the handler ran.
    let prevented = false;
    const watch = (event: Event) => {
      prevented = event.defaultPrevented;
    };
    document.addEventListener("submit", watch);
    await act(async () => {
      fireEvent.submit(form);
    });
    document.removeEventListener("submit", watch);

    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(prevented).toBe(true);
  });
});

/** An action result that stays pending until the test lets it go. */
function deferred<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const refusedRow = (overrides: Partial<StockLineResult> = {}): StockLineResult =>
  savedLine({
    field: "row-0-available",
    rowKey: "Size=S",
    outcome: "refused",
    value: 7,
    ...overrides,
  });
const quantityInput = () => screen.getByLabelText(`${t.quantity}: Shop`);
const atLocation = (id: string) =>
  fireEvent.change(screen.getByLabelText(t.location), { target: { value: id } });
const withPrice = (product: ProductDetailDto, priceAmountMinor: number): ProductDetailDto => ({
  ...product,
  variants: product.variants.map((v) => ({ ...v, priceAmountMinor })),
});

describe("F1: a retained quantity is an unsaved change", () => {
  it("keeps Save on and the unsaved note after the page refreshes, with no other edit", async () => {
    expect.hasAssertions();
    const view = renderEditor(single, stockOf(5));
    fireEvent.change(quantityInput(), { target: { value: "7" } });

    view.refresh({ ...single }, stockOf(5));

    expect(save()).toBeEnabled();
    expect(screen.getByText(t.unsaved)).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["available-w1"]);
    expect(lastPosted().get("available-w1")).toBe("7");
  });

  it("an older success does not rebaseline a quantity typed while the save ran, nor say Saved", async () => {
    expect.hasAssertions();
    const gate = deferred<FormState>();
    saveProductAction.mockReturnValueOnce(gate.promise);
    const view = renderEditor(single, stockOf(5));
    fireEvent.change(quantityInput(), { target: { value: "7" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    fireEvent.change(quantityInput(), { target: { value: "8" } });

    await act(async () => {
      gate.release({ status: "success", stock: [savedLine({ value: 7, available: 7 })] });
    });
    view.refresh({ ...single }, stockOf(7));

    await waitFor(() => expect(save()).toBeEnabled());
    expect(screen.getByRole("status")).toHaveTextContent("");
    expect(screen.getByText(t.unsaved)).toBeInTheDocument();
    expect(quantityInput()).toHaveValue("8");
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    expect(lastPosted().get("available-w1")).toBe("8");
  });
});

describe("F2: returning to the old baseline while a save runs", () => {
  it("keeps the newer quantity once the older one is acknowledged", async () => {
    expect.hasAssertions();
    const gate = deferred<FormState>();
    saveProductAction.mockReturnValueOnce(gate.promise);
    const view = renderEditor(single, stockOf(5));
    fireEvent.change(quantityInput(), { target: { value: "7" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    fireEvent.change(quantityInput(), { target: { value: "5" } });

    await act(async () => {
      gate.release({ status: "success", stock: [savedLine({ value: 7, available: 7 })] });
    });
    view.refresh({ ...single }, stockOf(7));

    await waitFor(() => expect(save()).toBeEnabled());
    expect(quantityInput()).toHaveValue("5");
    expect(screen.getByText(t.unsaved)).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    expect(lastPosted().get("available-w1")).toBe("5");
  });
});

describe("F3: the chosen location survives a metadata refresh", () => {
  it("focuses the quantity at the chosen second location after tracking is switched on", async () => {
    expect.hasAssertions();
    const untracked = sizes(["S", "M"], { tracksInventory: false });
    const view = renderEditor(untracked, twoLocations);
    atLocation("w2");
    fireEvent.click(editButton("v1"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: t.inventoryTracked }));
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    view.refresh(sizes(["S", "M"]), twoLocations);

    const input = await screen.findByLabelText(`${t.available}: S`);
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("50");
    expect(screen.getByLabelText(t.location)).toHaveValue("w2");
  });

  it("shows a refusal at a nondefault location after the saved price refreshes the table", async () => {
    expect.hasAssertions();
    const gate = deferred<FormState>();
    saveProductAction.mockReturnValueOnce(gate.promise);
    const view = renderEditor(multi, twoLocations);
    atLocation("w2");
    fireEvent.change(rowInput("S"), { target: { value: "51" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));

    // The price was saved, so the page refreshes with it along with the refusal of the quantity.
    view.refresh(withPrice(multi, 20000), twoLocations);
    await act(async () => {
      gate.release({
        status: "error",
        message: t.stockSaveFailed,
        fieldErrors: { "row-0-available": t.stockSaveFailed },
        stock: [refusedRow({ locationId: "w2" })],
      });
    });

    await waitFor(() => expect(screen.getByLabelText(t.location)).toHaveValue("w2"));
    expect(rowInput("S")).toHaveValue("51");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed, { selector: "p.text-xs" })).toBeInTheDocument();
    await waitFor(() => expect(rowInput("S")).toHaveFocus());
  });
});

describe("F4: a variants-table quantity kept while tracking is off", () => {
  const sOff: ProductDetailDto = {
    ...multi,
    variants: multi.variants.map((v) => (v.id === "v1" ? { ...v, tracksInventory: false } : v)),
  };

  it("says it will not be saved, keeps the draft, and writes no stock", async () => {
    expect.hasAssertions();
    const view = renderEditor(multi, stockOf(5, 6));
    fireEvent.change(rowInput("S"), { target: { value: "7" } });

    fireEvent.click(editButton("v1"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("switch", { name: t.inventoryTracked }));
    fireEvent.click(within(dialog).getByRole("button", { name: t.save }));
    await waitFor(() => expect(updateVariantDetailsAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(updateVariantDetailsAction.mock.calls[0]![1])).toEqual([]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    view.refresh(sOff, stockOf(5, 6));

    expect(screen.getByText(t.stockNotTrackedWarning)).toBeInTheDocument();
    await rename("Plush Bear XL");
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);

    view.refresh(multi, stockOf(5, 6));
    expect(rowInput("S")).toHaveValue("7");
    expect(screen.queryByText(t.stockNotTrackedWarning)).not.toBeInTheDocument();
  });

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)("is worded in %s", (locale, dictionary) => {
    expect.hasAssertions();
    const props = { ...baseProps, t: dictionary, locale, mode: "edit" as const };
    const view = render(<ProductEditor {...props} product={multi} stock={stockOf(5, 6)} />);
    fireEvent.change(screen.getByLabelText(`${dictionary.productEditor.available}: S`), {
      target: { value: "7" },
    });

    view.rerender(<ProductEditor {...props} product={sOff} stock={stockOf(5, 6)} />);

    expect(screen.getByText(dictionary.productEditor.stockNotTrackedWarning)).toBeInTheDocument();
  });
});

describe("F5: a refused line keeps its error until it is resolved", () => {
  it("survives a save at another location, and a retry clears only its own", async () => {
    expect.hasAssertions();
    saveProductAction
      .mockResolvedValueOnce({
        status: "error",
        message: t.stockSaveFailed,
        fieldErrors: { "row-0-available": t.stockSaveFailed },
        stock: [refusedRow()],
      })
      .mockResolvedValueOnce({
        status: "success",
        stock: [
          savedLine({
            field: "row-0-available",
            rowKey: "Size=S",
            locationId: "w2",
            value: 51,
            available: 51,
          }),
        ],
      })
      .mockResolvedValueOnce({
        status: "success",
        stock: [
          savedLine({
            field: "row-0-available",
            rowKey: "Size=S",
            locationId: "w1",
            value: 7,
            available: 7,
          }),
        ],
      });
    renderEditor(multi, twoLocations);
    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.click(save());
    await answered(1);
    await waitFor(() => expect(rowInput("S")).toHaveAttribute("aria-invalid", "true"));

    atLocation("w2");
    fireEvent.change(rowInput("S"), { target: { value: "51" } });
    fireEvent.click(save());
    // w2 never had an error, so a missing `aria-invalid` says nothing about the save: wait for the
    // answer itself (Save is back from "Saving…") before looking at the other location.
    await answered(2);
    await waitFor(() => expect(rowInput("S")).not.toHaveAttribute("aria-invalid"));

    atLocation("w1");
    expect(rowInput("S")).toHaveValue("7");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed, { selector: "p.text-xs" })).toBeInTheDocument();

    fireEvent.click(save());
    await answered(3);
    await waitFor(() => expect(rowInput("S")).not.toHaveAttribute("aria-invalid"));
    expect(
      screen.queryByText(t.stockSaveFailed, { selector: "p.text-xs" }),
    ).not.toBeInTheDocument();
  });

  it("shows the refused line when the location is switched while another save is still pending", async () => {
    expect.hasAssertions();
    const gate = deferred<FormState>();
    saveProductAction
      .mockResolvedValueOnce({
        status: "error",
        message: t.stockSaveFailed,
        fieldErrors: { "row-0-available": t.stockSaveFailed },
        stock: [refusedRow()],
      })
      .mockReturnValueOnce(gate.promise);
    renderEditor(multi, twoLocations);
    fireEvent.change(rowInput("S"), { target: { value: "7" } });
    fireEvent.click(save());
    await answered(1);
    await waitFor(() => expect(rowInput("S")).toHaveAttribute("aria-invalid", "true"));
    expect(save()).toBeEnabled();

    atLocation("w2");
    fireEvent.change(rowInput("S"), { target: { value: "51" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    // The save at w2 is still running: the button says so.
    expect(screen.getByRole("button", { name: t.saving })).toBeDisabled();

    atLocation("w1");

    expect(rowInput("S")).toHaveValue("7");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed, { selector: "p.text-xs" })).toBeInTheDocument();

    await act(async () => {
      gate.release({
        status: "success",
        stock: [
          savedLine({
            field: "row-0-available",
            rowKey: "Size=S",
            locationId: "w2",
            value: 51,
            available: 51,
          }),
        ],
      });
    });

    expect(await screen.findByRole("button", { name: t.save })).toBeEnabled();
    expect(screen.getByLabelText(t.location)).toHaveValue("w1");
    expect(rowInput("S")).toHaveValue("7");
    expect(rowInput("S")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(t.stockSaveFailed, { selector: "p.text-xs" })).toBeInTheDocument();
  });
});

describe("F7: an untouched quantity follows the server again", () => {
  it.each([
    ["single", () => quantityInput(), single],
    ["row", () => rowInput("S"), multi],
  ] as const)("%s: baseline 5, draft 7, server 9, back to 5 shows 9", async (_kind, input, p) => {
    expect.hasAssertions();
    const view = renderEditor(p, stockOf(5, 6));
    fireEvent.change(input(), { target: { value: "7" } });
    view.refresh({ ...p }, stockOf(9, 6));
    expect(input()).toHaveValue("7");

    fireEvent.change(input(), { target: { value: "5" } });

    expect(input()).toHaveValue("9");
    view.refresh({ ...p }, stockOf(11, 6));
    expect(input()).toHaveValue("11");
    await rename("Plush Bear XL");
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual([]);
  });
});

describe("F8: the quantity pattern", () => {
  const accepts = (pattern: string, text: string) => new RegExp(`^(?:${pattern})$`, "v").test(text);

  it.each([
    ["single", () => quantityInput(), single],
    ["row", () => rowInput("S"), multi],
  ] as const)(
    "%s: numeric keyboard and a pattern for ASCII, Arabic-Indic and Persian digits",
    (_kind, input, p) => {
      expect.hasAssertions();
      renderEditor(p, stockOf(5, 6));
      const control = input();
      const pattern = control.getAttribute("pattern");

      expect(control).toHaveAttribute("inputmode", "numeric");
      expect(pattern).not.toBeNull();
      for (const ok of ["5", "12", "٥", "٠٧", "۵", "۱۲", ""]) {
        expect(accepts(pattern!, ok)).toBe(true);
      }
      for (const bad of ["2.5", "-1", "abc", "5a"]) expect(accepts(pattern!, bad)).toBe(false);
    },
  );

  it("still sends a malformed quantity to the server's localized check", async () => {
    expect.hasAssertions();
    renderEditor(single, stockOf(5));
    fireEvent.change(quantityInput(), { target: { value: "2.5" } });

    fireEvent.click(save());

    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(lastPosted().get("available-w1")).toBe("2.5");
  });
});

describe("F6: opening-stock failures reach the new product's inputs", () => {
  it("seeds the refused opening quantities as retained drafts with the localized failure", async () => {
    expect.hasAssertions();
    const props = { ...baseProps, mode: "edit" as const };
    render(
      <ProductEditor
        {...props}
        product={single}
        stock={{
          ...twoLocations,
          byLocation: { w1: { v1: level(7) }, w2: { v1: level(0) } },
        }}
        initialStock={[{ locationId: "w2", quantity: 3 }]}
      />,
    );

    const refused = screen.getByLabelText(`${t.quantity}: Warehouse`);
    expect(refused).toHaveValue("3");
    expect(refused).toHaveAttribute("aria-invalid", "true");
    expect(within(refused.parentElement!).getByText(t.stockSaveFailed)).toBeInTheDocument();
    const saved = screen.getByLabelText(`${t.quantity}: Shop`);
    expect(saved).toHaveValue("7");
    expect(saved).not.toHaveAttribute("aria-invalid");
    await waitFor(() => expect(refused).toHaveFocus());

    expect(save()).toBeEnabled();
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    expect(quantityNames(lastPosted())).toEqual(["available-w2"]);
    expect(lastPosted().get("available-w2")).toBe("3");
  });
});

describe("Save pressed before the answer settles keeps the stock request identity (T5 hotfix)", () => {
  /**
   * Presses the REAL Save button with a native `.click()` at the first DOM commit in which the
   * answer's alert is on screen and Save is enabled, from a MutationObserver and OUTSIDE `act`, so
   * nothing flushes React's passive effects first. That is the earliest moment a person (or a
   * queued or assistive activation) can retry; the retry must still carry the attempt's identity.
   */
  async function pressSaveAtFirstEnabledCommit(alertText: string, settleAnswer: () => void) {
    const button = document.querySelector<HTMLButtonElement>('button[form="product-editor"]')!;
    expect(button.disabled).toBe(true);
    const reactEnv = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const previousAct = reactEnv.IS_REACT_ACT_ENVIRONMENT;
    reactEnv.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          observer.disconnect();
          reject(new Error("Save was never enabled with the answer on screen"));
        }, 5000);
        const observer = new MutationObserver(() => {
          if (button.disabled) return;
          if (document.querySelector('[role="alert"]')?.textContent !== alertText) return;
          observer.disconnect();
          clearTimeout(timer);
          button.click();
          resolve();
        });
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
        settleAnswer();
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      reactEnv.IS_REACT_ACT_ENVIRONMENT = previousAct;
    }
    await answerApplied();
  }

  it("retries an ambiguous answer with the same key, quantity and retry marker", async () => {
    expect.hasAssertions();
    const gate = deferred<FormState>();
    saveProductAction.mockReturnValueOnce(gate.promise);
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    const first = lastPosted();

    await pressSaveAtFirstEnabledCommit("Unknown", () =>
      gate.release({
        status: "error",
        message: "Unknown",
        fieldErrors: {},
        stock: [
          savedLine({ value: 7, outcome: "refused", unresolved: true, available: undefined }),
        ],
      }),
    );

    expect(saveProductAction).toHaveBeenCalledTimes(2);
    expect(lastPosted().get("available-w1")).toBe("7");
    expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
    expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
  });

  it("retries a lost reply with the same key, quantity and retry marker", async () => {
    expect.hasAssertions();
    let lose!: () => void;
    saveProductAction.mockReturnValueOnce(
      new Promise<FormState>((_resolve, reject) => {
        lose = () => reject(new Error("network"));
      }),
    );
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(1));
    const first = lastPosted();

    await pressSaveAtFirstEnabledCommit(en.formErrors.unexpected, () => lose());

    expect(saveProductAction).toHaveBeenCalledTimes(2);
    expect(lastPosted().get("available-w1")).toBe("7");
    expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
    expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
  });

  it("keeps the original key when the answer stopped before the stock step", async () => {
    expect.hasAssertions();
    saveProductAction.mockRejectedValueOnce(new Error("network"));
    renderEditor(single, stockOf(0));
    fireEvent.change(screen.getByLabelText(`${t.quantity}: Shop`), { target: { value: "7" } });
    fireEvent.click(save());
    await screen.findByRole("alert");
    await answerApplied();
    const first = lastPosted();

    const gate = deferred<FormState>();
    saveProductAction.mockReturnValueOnce(gate.promise);
    fireEvent.click(save());
    await waitFor(() => expect(saveProductAction).toHaveBeenCalledTimes(2));
    await pressSaveAtFirstEnabledCommit("Handle taken", () =>
      gate.release({
        status: "error",
        message: "Handle taken",
        fieldErrors: {},
        stock: [savedLine({ value: 7, outcome: "notAttempted", available: undefined })],
      }),
    );

    expect(saveProductAction).toHaveBeenCalledTimes(3);
    expect(lastPosted().get("available-w1")).toBe("7");
    expect(lastPosted().get("stock-key-available-w1")).toBe(first.get("stock-key-available-w1"));
    expect(lastPosted().get("stock-retry-available-w1")).toBe("1");
  });
});
