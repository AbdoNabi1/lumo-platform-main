import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CreateFulfillmentFormState } from "@/app/orders/[orderId]/fulfillment/actions";
import type { OrderDetailDto, OrderFulfilmentFactsDto } from "@/lib/api/orders";
import {
  factLine,
  LINE_A,
  LINE_B,
  newApiOrder,
  oldApiOrder,
  partialFacts,
  untouchedFacts,
} from "@/lib/fulfillment/test-fixtures";
import { en } from "@/messages/en";
import { OrderItemsCard } from "./order-items-card";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";

// Wave 3b-1b-2 fix round 1 (T3-1): creating a fulfilment revalidates the order page BEFORE the action answers, so the
// host re-renders with the NEW facts while the creation owner still holds the request's result. These tests use the
// REAL card with the REAL form / button; only the server action is a deferred stub, and every refresh is rendered in
// the SAME act that settles the action.
const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));
const pending: Array<(value: CreateFulfillmentFormState) => void> = [];
const action = vi.fn(
  (_previous: CreateFulfillmentFormState, _formData: FormData) =>
    new Promise<CreateFulfillmentFormState>((resolve) => {
      pending.push(resolve);
    }),
);
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  createFulfillmentAction: (previous: CreateFulfillmentFormState, formData: FormData) =>
    action(previous, formData),
}));

/** Everything allocated: nothing remains and the server no longer allows a create. */
function nothingLeftFacts(): OrderFulfilmentFactsDto {
  return untouchedFacts({
    status: "fulfilled",
    totals: {
      orderedUnits: 7,
      allocatedUnits: 7,
      allocatedUnshippedUnits: 7,
      shippedUnits: 0,
      deliveredUnits: 0,
      remainingToAllocate: 0,
      knownRemainingToAllocate: 0,
    },
    lines: [
      factLine(LINE_A, { allocatedUnits: 5, allocatedUnshippedUnits: 5, remainingToAllocate: 0 }),
      factLine(LINE_B, { allocatedUnits: 2, allocatedUnshippedUnits: 2, remainingToAllocate: 0 }),
    ],
    canCreate: { allowed: false, reason: "NOTHING_LEFT_TO_FULFIL" },
  });
}

const card = (order: OrderDetailDto, canFulfill = true) => (
  <OrderItemsCard order={order} t={en} locale="en" canFulfill={canFulfill} />
);
const copy = en.fulfilItemsForm;
const qty = (name: string) =>
  screen.getByLabelText(copy.quantityLabel.replace("{name}", name)) as HTMLInputElement;

/** The action settles AND the page's re-read arrives in one act — the order the real revalidation produces. */
async function settleAndRefresh(
  rerender: (ui: React.ReactElement) => void,
  result: CreateFulfillmentFormState,
  refreshed: OrderDetailDto,
  canFulfill = true,
) {
  await act(async () => {
    pending.shift()?.(result);
    rerender(card(refreshed, canFulfill));
    await Promise.resolve();
  });
}

beforeEach(() => {
  expect.hasAssertions();
  push.mockReset();
  action.mockClear();
  pending.length = 0;
});

afterEach(async () => {
  await act(async () => {
    for (const resolve of pending.splice(0)) resolve({ status: "idle" });
    await Promise.resolve();
  });
  cleanup();
});

describe("partial host (the quantity form)", () => {
  const partialOrder = () => newApiOrder({ partial: true });
  const refused = (message: string): CreateFulfillmentFormState => ({
    status: "error",
    message,
    fieldErrors: {},
  });

  it("a whole-remaining success whose refresh leaves nothing to fulfil still navigates to the RETURNED id", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      { status: "success", fulfillmentOrderId: "ful-new" },
      newApiOrder({ partial: true, facts: nothingLeftFacts() }),
    );

    await waitFor(() => expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillments/ful-new"));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a refusal (a competing allocation took the capacity) stays visible with the draft until dismissed", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    fireEvent.change(qty("Product a"), { target: { value: "4" } });
    fireEvent.change(qty("Product b"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      refused("More than what is left"),
      newApiOrder({ partial: true, facts: nothingLeftFacts() }),
    );

    expect(screen.getByText("More than what is left")).toBeInTheDocument();
    expect(qty("Product a").value).toBe("4");
    expect(qty("Product b").value).toBe("1");
    expect(push).not.toHaveBeenCalled();
    // no capacity: nothing new can start from here, and the form says so
    expect(screen.getByRole("button", { name: copy.submit })).toBeDisabled();
    expect(screen.getByText(copy.unavailableNow)).toBeInTheDocument();
    expect(qty("Product a")).toBeDisabled();
    // even a forced submit (Enter in a field) starts nothing once creation is closed
    fireEvent.submit(
      screen.getByRole("button", { name: copy.submit }).closest("form") as HTMLFormElement,
    );
    expect(action).toHaveBeenCalledTimes(1);

    // the explicit dismissal removes it and hands focus to the card's stable heading
    fireEvent.click(screen.getByRole("button", { name: copy.dismiss }));
    await waitFor(() => expect(screen.queryByText("More than what is left")).toBeNull());
    expect(screen.queryByRole("button", { name: copy.open })).toBeNull();
    await waitFor(() =>
      expect(document.getElementById(ORDER_FULFILLMENT_HEADING_ID)).toHaveFocus(),
    );
  });

  it("turning partial mode off mid-request does not swap the owner out: the refusal and the draft stay", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    fireEvent.change(qty("Product a"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: copy.submit }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      refused("Partial fulfilment is turned off"),
      newApiOrder({ partial: false }),
    );

    expect(screen.getByText("Partial fulfilment is turned off")).toBeInTheDocument();
    expect(qty("Product a").value).toBe("2");
    // the whole-order owner of the new mode is offered separately, and the old form cannot start a request
    expect(screen.getByRole("button", { name: copy.submit })).toBeDisabled();
  });

  it("the refreshed facts gate a NEW operation only: a closed form is gone, an open one cannot submit", async () => {
    const { rerender } = render(card(partialOrder()));
    expect(screen.getByRole("button", { name: copy.open })).toBeInTheDocument();
    rerender(card(newApiOrder({ partial: true, facts: nothingLeftFacts() })));
    expect(screen.queryByRole("button", { name: copy.open })).toBeNull();
    rerender(card(partialOrder()));
    expect(screen.getByRole("button", { name: copy.open })).toBeInTheDocument();
  });

  it("a viewer never sees the quantity form, whatever the facts say", () => {
    render(card(partialOrder(), false));
    expect(screen.queryByRole("button", { name: copy.open })).toBeNull();
  });

  it("while eligible the form keeps following the server's remaining numbers", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    expect(screen.getByText(copy.ofRemaining.replace("{remaining}", "5"))).toBeInTheDocument();
    rerender(
      card(
        newApiOrder({
          partial: true,
          facts: untouchedFacts({
            lines: [factLine(LINE_A, { remainingToAllocate: 3 }), factLine(LINE_B)],
          }),
        }),
      ),
    );
    expect(screen.getByText(copy.ofRemaining.replace("{remaining}", "3"))).toBeInTheDocument();
  });
});

// Fix round 2 (T3-1): a refresh that leaves creation ALLOWED (a competing allocation took only part of the
// capacity) must not rewrite or drop what was submitted. Real card + real form; deferred action; the refresh is
// rendered in the SAME act that settles the action.
describe("partial host — the submitted draft survives an eligible same-act refresh", () => {
  const partialOrder = () => newApiOrder({ partial: true });
  const refused = (message: string): CreateFulfillmentFormState => ({
    status: "error",
    message,
    fieldErrors: {},
  });
  /** A competing allocation took 2 of the 5 `a` units; `b` is untouched; creation stays allowed. */
  const twoOfAGone = () => newApiOrder({ partial: true, facts: partialFacts() });
  /** A competing allocation took ALL 5 `a` units; `b` still has 2; creation stays allowed. */
  const allOfAGone = () =>
    newApiOrder({
      partial: true,
      facts: untouchedFacts({
        status: "partially_fulfilled",
        totals: {
          orderedUnits: 7,
          allocatedUnits: 5,
          allocatedUnshippedUnits: 5,
          shippedUnits: 0,
          deliveredUnits: 0,
          remainingToAllocate: 2,
          knownRemainingToAllocate: 2,
        },
        lines: [
          factLine(LINE_A, {
            allocatedUnits: 5,
            allocatedUnshippedUnits: 5,
            remainingToAllocate: 0,
          }),
          factLine(LINE_B),
        ],
      }),
    });
  const submitted = (index = 0) => action.mock.calls[index]?.[1] as FormData;
  const ofRemaining = (n: number) => copy.ofRemaining.replace("{remaining}", String(n));
  const submit = () => fireEvent.click(screen.getByRole("button", { name: copy.submit }));

  it("submitted DEFAULTS (a=5, b=2) stay 5 and 2 after a refresh that leaves a=3; the over-limit field is flagged", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(submitted().get("quantity_a")).toBe("5");
    expect(submitted().get("quantity_b")).toBe("2");

    await settleAndRefresh(rerender, refused("More than what is left"), twoOfAGone());

    expect(screen.getByText("More than what is left")).toBeInTheDocument();
    // the quantity the merchant just submitted is still what is on screen ...
    expect(qty("Product a").value).toBe("5");
    expect(qty("Product b").value).toBe("2");
    // ... beside the REFRESHED remaining, and the field that now exceeds it says so
    expect(screen.getByText(ofRemaining(3))).toBeInTheDocument();
    expect(qty("Product a")).toHaveAttribute("aria-invalid", "true");
    expect(
      document.getElementById(qty("Product a").getAttribute("aria-describedby") ?? ""),
    ).toHaveTextContent(copy.quantityInvalid.replace("{max}", "3"));
    expect(qty("Product b")).not.toHaveAttribute("aria-invalid");
    // a NEW submission is checked against the live limit: the unchanged draft is not re-sent
    submit();
    expect(action).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("an explicitly chosen a=4 row stays on screen when the refresh leaves a with nothing remaining", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    fireEvent.change(qty("Product a"), { target: { value: "4" } });
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(submitted().get("quantity_a")).toBe("4");

    await settleAndRefresh(rerender, refused("More than what is left"), allOfAGone());

    expect(screen.getByText("More than what is left")).toBeInTheDocument();
    expect(qty("Product a").value).toBe("4");
    expect(qty("Product b").value).toBe("2");
    expect(screen.getByText(ofRemaining(0))).toBeInTheDocument();
    expect(qty("Product a")).toHaveAttribute("aria-invalid", "true");
    submit();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("re-edit after a refusal: lowering the flagged field to the refreshed remaining re-submits the corrected draft", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    await settleAndRefresh(rerender, refused("More than what is left"), twoOfAGone());

    fireEvent.change(qty("Product a"), { target: { value: "3" } });
    expect(qty("Product a")).not.toHaveAttribute("aria-invalid");
    // the untouched row keeps what it submitted
    expect(qty("Product b").value).toBe("2");
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(submitted(1).getAll("includeItem")).toEqual(["a", "b"]);
    expect(submitted(1).get("quantity_a")).toBe("3");
    expect(submitted(1).get("quantity_b")).toBe("2");

    await settleAndRefresh(
      rerender,
      { status: "success", fulfillmentOrderId: "ful-created" },
      newApiOrder({ partial: true, facts: nothingLeftFacts() }),
    );
    await waitFor(() =>
      expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillments/ful-created"),
    );
  });

  it("re-edit after a refusal: a row the server no longer offers can be set to 0 and is then left out", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    fireEvent.change(qty("Product a"), { target: { value: "4" } });
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    await settleAndRefresh(rerender, refused("More than what is left"), allOfAGone());

    fireEvent.change(qty("Product a"), { target: { value: "0" } });
    expect(qty("Product a")).not.toHaveAttribute("aria-invalid");
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(submitted(1).getAll("includeItem")).toEqual(["b"]);
    expect(submitted(1).get("quantity_b")).toBe("2");
    expect([...submitted(1).keys()].filter((key) => key.endsWith("_a"))).toEqual([]);
  });

  it("the stepper brings an over-limit submitted quantity down to the refreshed remaining", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    await settleAndRefresh(rerender, refused("More than what is left"), twoOfAGone());

    fireEvent.click(screen.getAllByRole("button", { name: copy.decrease })[0] as HTMLElement);
    expect(qty("Product a").value).toBe("3");
    expect(qty("Product a")).not.toHaveAttribute("aria-invalid");
  });

  it("Cancel ends the submitted draft: reopening follows the live offer again, with no stale refusal", async () => {
    const { rerender } = render(card(partialOrder()));
    fireEvent.click(screen.getByRole("button", { name: copy.open }));
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    await settleAndRefresh(rerender, refused("More than what is left"), allOfAGone());
    expect(qty("Product a").value).toBe("5");

    fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
    fireEvent.click(await screen.findByRole("button", { name: copy.open }));

    // the dismissed draft is gone: only what the server offers NOW, at its remaining numbers
    expect(screen.queryByText("More than what is left")).toBeNull();
    expect(screen.queryByLabelText(copy.quantityLabel.replace("{name}", "Product a"))).toBeNull();
    expect(qty("Product b").value).toBe("2");
    expect(screen.getByText(ofRemaining(2))).toBeInTheDocument();
  });
});

describe("whole-order-only host (the button)", () => {
  const wholeOrder = () => newApiOrder({ partial: false });
  const start = () =>
    fireEvent.click(screen.getByRole("button", { name: en.orderPage.fulfillItems }));

  it("a success whose refresh leaves nothing to fulfil still navigates to the RETURNED id", async () => {
    const { rerender } = render(card(wholeOrder()));
    start();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      { status: "success", fulfillmentOrderId: "ful-new" },
      newApiOrder({ partial: false, facts: nothingLeftFacts() }),
    );

    await waitFor(() => expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillments/ful-new"));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("a refusal stays visible after the refresh closes creation, and Dismiss removes it", async () => {
    const { rerender } = render(card(wholeOrder()));
    start();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      { status: "error", message: "A competing fulfilment won", fieldErrors: {} },
      newApiOrder({ partial: false, facts: nothingLeftFacts() }),
    );

    expect(screen.getByRole("alert")).toHaveTextContent("A competing fulfilment won");
    expect(screen.getByRole("button", { name: en.orderPage.fulfillItems })).toBeDisabled();
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: copy.dismiss }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
    await waitFor(() =>
      expect(document.getElementById(ORDER_FULFILLMENT_HEADING_ID)).toHaveFocus(),
    );
  });

  it("with nothing engaged, refreshed facts that close creation simply remove the button", () => {
    const { rerender } = render(card(wholeOrder()));
    expect(screen.getByRole("button", { name: en.orderPage.fulfillItems })).toBeInTheDocument();
    rerender(card(newApiOrder({ partial: false, facts: nothingLeftFacts() })));
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
  });

  it("a viewer never sees the button", () => {
    render(card(wholeOrder(), false));
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
  });
});

describe("unsupported host (an older API)", () => {
  it("a success whose refresh turns the status still navigates to the old singular screen", async () => {
    const { rerender } = render(card(oldApiOrder()));
    fireEvent.click(screen.getByRole("button", { name: en.orderPage.fulfillItems }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));

    await settleAndRefresh(
      rerender,
      { status: "success", fulfillmentOrderId: "ful-new" },
      oldApiOrder({ fulfillmentStatus: "in_progress" }),
    );

    await waitFor(() => expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillment"));
  });

  it("a viewer never sees the button", () => {
    render(card(oldApiOrder(), false));
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
  });
});
