import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FormState } from "@/lib/api/mutation";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

// Wave 3b-1b, Sol task-4 review finding 1, order-page path: the REAL server card (it reads the fulfillment
// and decides eligibility) + the REAL client owner + the REAL dialog + a deferred (mocked) server action.
// The order page re-renders the card after every mark-shipped outcome — refusals included — with a
// refreshed order and fulfillment; the dialog must survive that and focus must land on the page heading.
const mocks = vi.hoisted(() => ({
  fetchFulfillmentByOrder: vi.fn(),
  mark: vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>(),
}));
vi.mock("@/lib/api/fulfillment", () => ({
  fetchFulfillmentByOrder: mocks.fetchFulfillmentByOrder,
}));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  markFulfillmentShippedAction: (previous: FormState, formData: FormData) =>
    mocks.mark(previous, formData),
}));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));
vi.mock("./fulfill-items-button", () => ({ FulfillItemsButton: () => null }));

const { OrderMarkShippedCard } = await import("./order-mark-shipped-card");
const { ORDER_FULFILLMENT_HEADING_ID } = await import("./order-items-card");

const copy = en.fulfillmentLifecycle;
const body = () => within(document.body);
const inFlight: Array<(value: FormState) => void> = [];
const ok = (status: string, id = "ful-1") => ({
  outcome: "ok",
  fulfillment: { id, orderRef: "order-1", status, items: [] },
});

/** The page's server tree for one render: the stable fulfillment heading + the real card. */
async function page(options: { readonly allows?: boolean; readonly t?: Dictionary } = {}) {
  const card = await OrderMarkShippedCard({
    orderId: "order-1",
    orderAllowsShipping: options.allows ?? true,
    t: options.t ?? en,
  });
  return (
    <>
      <h2 id={ORDER_FULFILLMENT_HEADING_ID} tabIndex={-1}>
        Fulfillment
      </h2>
      <button type="button">Elsewhere</button>
      {card}
    </>
  );
}

function deferredAction() {
  let settle: (value: FormState) => void = () => undefined;
  mocks.mark.mockImplementation(
    () =>
      new Promise<FormState>((resolve) => {
        settle = resolve;
        inFlight.push(resolve);
      }),
  );
  return {
    /** Settles the action AND re-renders the page owner with the refreshed server data in ONE act. */
    finish: (result: FormState, refresh: () => Promise<void>) =>
      act(async () => {
        settle(result);
        await refresh();
        await Promise.resolve();
      }),
  };
}

const refusal = (message: string): FormState => ({ status: "error", message, fieldErrors: {} });
const trigger = () => screen.getByRole("button", { name: copy.markShipped });
const field = (label: string) => body().getByLabelText(label) as HTMLInputElement;
const submitButton = () => body().getByRole("button", { name: copy.submit });
const heading = () => document.getElementById(ORDER_FULFILLMENT_HEADING_ID);

async function openAndType() {
  fireEvent.click(trigger());
  await body().findByRole("dialog", { name: copy.markShippedTitle });
  fireEvent.change(field(copy.carrierName), { target: { value: "Local Courier" } });
  fireEvent.change(field(copy.trackingNumber), { target: { value: "TRK 9" } });
}

async function mountAndSubmit(status = "packing_completed") {
  mocks.fetchFulfillmentByOrder.mockResolvedValue(ok(status));
  const view = render(await page());
  const refresh = async (nextStatus: string | "failed-read", allows = true) => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(
      nextStatus === "failed-read" ? { outcome: "error", message: "x" } : ok(nextStatus),
    );
    view.rerender(await page({ allows }));
  };
  await openAndType();
  fireEvent.click(submitButton());
  await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));
  return { view, refresh };
}

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchFulfillmentByOrder.mockReset();
  mocks.mark.mockReset();
});
afterEach(async () => {
  await act(async () => {
    for (const resolve of inFlight.splice(0)) resolve({ status: "idle" });
    await Promise.resolve();
  });
  cleanup();
});

describe("OrderMarkShippedCard + owner — the dialog survives the order page's re-read", () => {
  it("refusal + tracking_assigned: the dialog, the draft and the refusal stay; no second dispatch is possible", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();

    await finish(refusal(copy.errorCarrierManaged), () => refresh("tracking_assigned"));

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorCarrierManaged);
    expect(field(copy.carrierName).value).toBe("Local Courier");
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
    expect(screen.getByText(en.fulfillmentLifecycle.orderCardTitle)).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
    fireEvent.submit(submitButton().closest("form") as HTMLFormElement);
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  it("a newly cancelled / refunded order (the page now says it can't ship) keeps the refusal; closing it leaves Dismiss, which retires the card", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();

    await finish(refusal(copy.errorPaymentRefunded), () => refresh("packing_completed", false));

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorPaymentRefunded);
    expect(field(copy.carrierName).value).toBe("Local Courier");

    fireEvent.click(body().getByRole("button", { name: copy.cancel }));
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorPaymentRefunded);
    expect(screen.queryByText(copy.markShippedOrderHint)).toBeNull();
    const dismiss = screen.getByRole("button", { name: copy.dismissRefusal });
    await waitFor(() => expect(dismiss).toHaveFocus());

    fireEvent.click(dismiss);

    // nothing left to do: the whole card goes, focus is already on the heading that stays
    expect(screen.queryByText(copy.orderCardTitle)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it("success + shipment_dispatched: the dialog closes, it is announced and focus lands on the page's fulfillment heading", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();

    await finish({ status: "success" }, () => refresh("shipment_dispatched"));

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  it("success on an order that is cancelled by the same refresh still finishes on the heading", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();

    await finish({ status: "success" }, () => refresh("shipment_dispatched", false));

    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it("the fulfillment read failing on the re-read does not drop the owner of the operation it started", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();

    await finish(refusal(copy.errorNotAvailable), () => refresh("failed-read"));

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorNotAvailable);
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
  });

  it("pending, dismissed with Escape, then success + dispatched: focus still reaches the heading (no body)", async () => {
    const { finish } = deferredAction();
    const { refresh } = await mountAndSubmit();
    fireEvent.keyDown(await body().findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    const busy = screen.getByRole("button", { name: copy.submitting });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(busy);
    expect(body().queryByRole("dialog")).toBeNull();

    await finish({ status: "success" }, () => refresh("shipment_dispatched"));

    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  /** Submit, dismiss the dialog while the request runs (Radix hands focus back to the busy trigger). */
  async function pendingDismissed(how: "cancel" | "escape") {
    const deferred = deferredAction();
    const mounted = await mountAndSubmit();
    if (how === "cancel") fireEvent.click(body().getByRole("button", { name: copy.cancel }));
    else fireEvent.keyDown(await body().findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    const busy = screen.getByRole("button", { name: copy.submitting });
    await waitFor(() => expect(busy).toHaveFocus());
    return { ...deferred, ...mounted, busy };
  }

  it.each(["cancel", "escape"] as const)(
    "pending, dismissed with %s, then an eligibility-changing refusal: the refusal is shown and focus moves to Dismiss, not the body",
    async (how) => {
      const { finish, refresh, busy } = await pendingDismissed(how);

      await finish(refusal(copy.errorAlreadyShipped), () => refresh("shipment_dispatched"));

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorAlreadyShipped);
      const dismiss = screen.getByRole("button", { name: copy.dismissRefusal });
      expect(busy.isConnected).toBe(false);
      expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(dismiss));
      expect(document.activeElement).not.toBe(document.body);
      expect(mocks.mark).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["cancel", "escape"] as const)(
    "pending, dismissed with %s, focus moved to an unrelated control before the refusal settles: it stays there",
    async (how) => {
      const { finish, refresh } = await pendingDismissed(how);
      const other = screen.getByRole("button", { name: "Elsewhere" });
      other.focus();
      expect(other).toHaveFocus();

      await finish(refusal(copy.errorAlreadyShipped), () => refresh("shipment_dispatched"));

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorAlreadyShipped);
      expect(screen.getByRole("button", { name: copy.dismissRefusal })).toBeInTheDocument();
      expect(document.activeElement).toBe(other);
      expect(mocks.mark).toHaveBeenCalledTimes(1);
    },
  );

  it("an idle ineligible card renders nothing and the viewer-free server gate is not re-decided on the client", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("tracking_assigned"));
    const view = render(await page());
    expect(screen.queryByText(copy.orderCardTitle)).toBeNull();

    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("packing_completed"));
    view.rerender(await page());
    expect(screen.getByRole("button", { name: copy.markShipped })).toBeInTheDocument();

    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("packing_completed"));
    view.rerender(await page({ allows: false }));
    expect(screen.queryByText(copy.orderCardTitle)).toBeNull();
  });

  it("is in Arabic, including the Dismiss control", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("packing_completed"));
    const view = render(await page({ t: ar }));
    expect(
      screen.getByRole("button", { name: ar.fulfillmentLifecycle.markShipped }),
    ).toBeInTheDocument();
    expect(ar.fulfillmentLifecycle.dismissRefusal).not.toBe(en.fulfillmentLifecycle.dismissRefusal);
    view.unmount();
  });
});
