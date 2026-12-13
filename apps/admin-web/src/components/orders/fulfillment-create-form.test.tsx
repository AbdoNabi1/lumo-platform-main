import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { OrderDetailItemDto } from "@/lib/api/orders";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";
import { FulfillmentCreateForm } from "./fulfillment-create-form";

const createFulfillmentAction =
  vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>();
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  createFulfillmentAction: (previous: FormState, formData: FormData) =>
    createFulfillmentAction(previous, formData),
}));

const line = (over: Partial<OrderDetailItemDto>): OrderDetailItemDto => ({
  id: "line-1",
  productId: "product-1",
  name: "Shirt",
  variantRef: null,
  sku: null,
  variantTitle: null,
  unitPriceMinor: 1000,
  quantity: 2,
  lineTotalMinor: 2000,
  ...over,
});

beforeEach(() => {
  expect.hasAssertions();
  createFulfillmentAction.mockReset();
  createFulfillmentAction.mockResolvedValue({ status: "success" });
});

describe("FulfillmentCreateForm — order-line refs (wave 3b-1b, R4)", () => {
  it("submits orderItemRef for each included line and variantRef only where the line has one", async () => {
    render(
      <FulfillmentCreateForm
        orderId="order-1"
        t={en}
        items={[
          line({ id: "line-1", variantRef: "variant-1" }),
          line({ id: "line-2", productId: "product-2", variantRef: null }),
        ]}
      />,
    );

    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    fireEvent.click(screen.getByRole("button", { name: en.fulfillmentCreateForm.submit }));

    await waitFor(() => expect(createFulfillmentAction).toHaveBeenCalledTimes(1));
    const form = createFulfillmentAction.mock.calls[0]?.[1] as FormData;
    expect(form.get("orderRef")).toBe("order-1");
    expect(form.getAll("includeItem")).toEqual(["line-1", "line-2"]);
    expect(form.get("productRef_line-1")).toBe("product-1");
    expect(form.get("orderItemRef_line-1")).toBe("line-1");
    expect(form.get("variantRef_line-1")).toBe("variant-1");
    expect(form.get("orderItemRef_line-2")).toBe("line-2");
    expect(form.has("variantRef_line-2")).toBe(false);
  });

  it("an unchecked line's refs travel but its id is not included, so the action ignores them", async () => {
    render(
      <FulfillmentCreateForm
        orderId="order-1"
        t={en}
        items={[line({ id: "line-1" }), line({ id: "line-2", productId: "product-2" })]}
      />,
    );

    fireEvent.click(screen.getAllByRole("checkbox")[1] as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: en.fulfillmentCreateForm.submit }));

    await waitFor(() => expect(createFulfillmentAction).toHaveBeenCalledTimes(1));
    const form = createFulfillmentAction.mock.calls[0]?.[1] as FormData;
    expect(form.getAll("includeItem")).toEqual(["line-2"]);
    expect(form.get("orderItemRef_line-2")).toBe("line-2");
  });
});
