import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CreateFulfillmentFormState } from "@/app/orders/[orderId]/fulfillment/actions";
import { FULFILLMENT_UI_VERSION } from "@/lib/fulfillment/ui-version";
import { en } from "@/messages/en";
import { FulfillItemsButton, type FulfillLine } from "./fulfill-items-button";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
const createFulfillmentAction =
  vi.fn<
    (
      previous: CreateFulfillmentFormState,
      formData: FormData,
    ) => Promise<CreateFulfillmentFormState>
  >();
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  createFulfillmentAction: (previous: CreateFulfillmentFormState, formData: FormData) =>
    createFulfillmentAction(previous, formData),
}));

const lines: FulfillLine[] = [
  { orderItemRef: "item-1", productRef: "product-1", variantRef: null, quantity: 2 },
];

beforeEach(() => {
  expect.hasAssertions();
  push.mockReset();
  createFulfillmentAction.mockReset();
});

describe("FulfillItemsButton — whole order, to the CREATED fulfilment", () => {
  it("submits every line at its quantity with the UI version, then goes to the id the action RETURNED", async () => {
    createFulfillmentAction.mockResolvedValue({
      status: "success",
      fulfillmentOrderId: "ful-created",
    });
    render(<FulfillItemsButton orderId="order-1" lines={lines} mode="whole-order-only" t={en} />);

    fireEvent.click(screen.getByRole("button", { name: "Fulfill items" }));

    await waitFor(() => expect(createFulfillmentAction).toHaveBeenCalledTimes(1));
    const form = createFulfillmentAction.mock.calls[0]?.[1] as FormData;
    expect(form.get("orderRef")).toBe("order-1");
    expect(form.get("fulfillmentUiVersion")).toBe(FULFILLMENT_UI_VERSION);
    expect(form.getAll("includeItem")).toEqual(["item-1"]);
    expect(form.get("productRef_item-1")).toBe("product-1");
    expect(form.get("orderItemRef_item-1")).toBe("item-1");
    expect(form.get("quantity_item-1")).toBe("2");
    // The returned id, never a lookup of the newest: a concurrent create elsewhere cannot redirect this merchant.
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillments/ful-created"),
    );
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("an OLD API has no per-fulfilment route: it goes to the old singular screen instead", async () => {
    createFulfillmentAction.mockResolvedValue({
      status: "success",
      fulfillmentOrderId: "ful-created",
    });
    render(<FulfillItemsButton orderId="order-1" lines={lines} mode="unsupported" t={en} />);

    fireEvent.click(screen.getByRole("button", { name: "Fulfill items" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillment"));
  });

  it("stays on the page and shows the reason when the fulfillment cannot be opened (no navigation)", async () => {
    createFulfillmentAction.mockResolvedValue({
      status: "error",
      message: "Could not open the fulfillment",
      fieldErrors: {},
    });
    render(<FulfillItemsButton orderId="order-1" lines={lines} mode="whole-order-only" t={en} />);

    fireEvent.click(screen.getByRole("button", { name: "Fulfill items" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not open the fulfillment");
    expect(push).not.toHaveBeenCalled();
  });

  it("does nothing for an order with nothing to submit", () => {
    render(<FulfillItemsButton orderId="order-1" lines={[]} mode="whole-order-only" t={en} />);

    expect(screen.getByRole("button", { name: "Fulfill items" })).toBeDisabled();
  });

  it("submits each line's own orderItemRef and, only when the order recorded one, its variantRef", async () => {
    createFulfillmentAction.mockResolvedValue({ status: "success", fulfillmentOrderId: "f" });
    render(
      <FulfillItemsButton
        orderId="order-1"
        mode="whole-order-only"
        lines={[
          { orderItemRef: "line-1", productRef: "product-1", variantRef: "variant-1", quantity: 1 },
          { orderItemRef: "line-2", productRef: "product-2", variantRef: null, quantity: 3 },
        ]}
        t={en}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Fulfill items" }));

    await waitFor(() => expect(createFulfillmentAction).toHaveBeenCalledTimes(1));
    const form = createFulfillmentAction.mock.calls[0]?.[1] as FormData;
    expect(form.getAll("includeItem")).toEqual(["line-1", "line-2"]);
    expect(form.get("variantRef_line-1")).toBe("variant-1");
    expect(form.has("variantRef_line-2")).toBe(false);
    expect(form.get("quantity_line-2")).toBe("3");
  });
});
