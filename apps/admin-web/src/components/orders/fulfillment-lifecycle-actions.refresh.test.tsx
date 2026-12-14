import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";
import { FulfillmentLifecycleActions } from "./fulfillment-lifecycle-actions";

// Wave 3b-1b, Sol task-4 review finding 1: the REAL Actions owner + the REAL dialog + a deferred (mocked)
// server action. The server action revalidates the page after EVERY outcome, refusals included, so the
// owner is re-rendered with a refreshed status / order flag in the same turn the result settles. The
// refresh must neither unmount the dialog (draft, refusal, in-flight request) nor lose focus.
const mocks = vi.hoisted(() => ({
  mark: vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>(),
}));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  advanceFulfillmentAction: vi.fn(),
  recordFulfillmentWebhookAction: vi.fn(),
  reserveFulfillmentAction: vi.fn(),
  markFulfillmentShippedAction: (previous: FormState, formData: FormData) =>
    mocks.mark(previous, formData),
}));

const HEADING_ID = "fulfillment-actions-heading";
const body = () => within(document.body);
const copy = en.fulfillmentLifecycle;
const inFlight: Array<(value: FormState) => void> = [];

function owner(
  status: string,
  options: { readonly orderAllowsShipping?: boolean; readonly canMarkShipped?: boolean } = {},
) {
  return (
    <FulfillmentLifecycleActions
      orderId="order-1"
      fulfillmentOrderId="ful-1"
      status={status}
      canMarkShipped={options.canMarkShipped ?? true}
      canManage
      orderAllowsShipping={options.orderAllowsShipping ?? true}
      t={en}
    />
  );
}

/** One deferred request; `finish` settles it AND re-renders the owner with the refreshed props in ONE act. */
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
    finish: (result: FormState, refresh: () => void) =>
      act(async () => {
        settle(result);
        refresh();
        await Promise.resolve();
      }),
  };
}

const refusal = (message: string): FormState => ({ status: "error", message, fieldErrors: {} });
const trigger = () => screen.getByRole("button", { name: copy.markShipped });
const field = (label: string) => body().getByLabelText(label) as HTMLInputElement;
const submitButton = () => body().getByRole("button", { name: copy.submit });
const heading = () => document.getElementById(HEADING_ID);

async function openAndType() {
  fireEvent.click(trigger());
  await body().findByRole("dialog", { name: copy.markShippedTitle });
  fireEvent.change(field(copy.carrierName), { target: { value: "Local Courier" } });
  fireEvent.change(field(copy.trackingNumber), { target: { value: "TRK 9" } });
}

beforeEach(() => {
  expect.hasAssertions();
  mocks.mark.mockReset();
});
afterEach(async () => {
  await act(async () => {
    for (const resolve of inFlight.splice(0)) resolve({ status: "idle" });
    await Promise.resolve();
  });
  cleanup();
});

describe("FulfillmentLifecycleActions — the dialog survives the page's re-read", () => {
  it("a refusal that makes the fulfillment ineligible (CARRIER_MANAGED → tracking_assigned) keeps the dialog, the draft and the message", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    await finish(refusal(copy.errorCarrierManaged), () =>
      view.rerender(owner("tracking_assigned")),
    );

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorCarrierManaged);
    expect(field(copy.carrierName).value).toBe("Local Courier");
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
    // the new status is what the page now shows: webhook recorder yes, a NEW hand-off no
    expect(
      screen.getByRole("button", { name: copy.recordWebhook, hidden: true }),
    ).toBeInTheDocument();
    expect(heading()).toBeInTheDocument();
    // a refused hand-off that can no longer happen is not offered a second dispatch
    expect(submitButton()).toBeDisabled();
    fireEvent.submit(submitButton().closest("form") as HTMLFormElement);
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  it("closing it leaves the refusal under the card with Dismiss; Dismiss retires it and focus rests on the stable heading", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));
    await finish(refusal(copy.errorAlreadyShipped), () =>
      view.rerender(owner("shipment_dispatched")),
    );
    await body().findByRole("alert");

    fireEvent.click(body().getByRole("button", { name: copy.cancel }));

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorAlreadyShipped);
    const dismiss = screen.getByRole("button", { name: copy.dismissRefusal });
    await waitFor(() => expect(dismiss).toHaveFocus());
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();

    fireEvent.click(dismiss);

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: copy.dismissRefusal })).toBeNull();
    expect(document.activeElement).toBe(heading());
  });

  it("a newly cancelled / refunded order (ORDER_NOT_OPEN, PAYMENT_REFUNDED) keeps the refusal as well", async () => {
    for (const message of [copy.errorOrderNotOpen, copy.errorPaymentRefunded]) {
      mocks.mark.mockReset();
      const { finish } = deferredAction();
      const view = render(owner("packing_completed"));
      await openAndType();
      fireEvent.click(submitButton());
      await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

      await finish(refusal(message), () =>
        view.rerender(owner("packing_completed", { orderAllowsShipping: false })),
      );

      const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(message);
      expect(field(copy.carrierName).value).toBe("Local Courier");
      view.unmount();
      cleanup();
    }
  });

  it("success + shipment_dispatched: the dialog closes, 'Marked as shipped' is announced and focus lands on the surviving heading", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    await finish({ status: "success" }, () => view.rerender(owner("shipment_dispatched")));

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(heading()).toHaveTextContent(copy.title);
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  it("success when the refreshed status leaves NOTHING else to show: the card (its heading) is kept until focus is there", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    // `closed` has no reserve / advance / webhook section at all
    await finish({ status: "success" }, () => view.rerender(owner("closed")));

    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
  });

  it("pending, dismissed with Escape, then the refresh arrives: success still reaches the stable heading", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(await body().findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    // still in flight: the trigger refuses a second request
    expect(screen.getByRole("button", { name: copy.submitting })).toHaveAttribute(
      "aria-disabled",
      "true",
    );

    await finish({ status: "success" }, () => view.rerender(owner("shipment_dispatched")));

    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  /** Submit, dismiss the dialog while the request runs (Radix hands focus back to the busy trigger). */
  async function pendingDismissed(how: "cancel" | "escape") {
    const deferred = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));
    if (how === "cancel") fireEvent.click(body().getByRole("button", { name: copy.cancel }));
    else fireEvent.keyDown(await body().findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    const busy = screen.getByRole("button", { name: copy.submitting });
    await waitFor(() => expect(busy).toHaveFocus());
    return { ...deferred, view, busy };
  }

  it.each(["cancel", "escape"] as const)(
    "pending, dismissed with %s, then an eligibility-changing refusal: the refusal is shown and focus moves to Dismiss, not the body",
    async (how) => {
      const { finish, view, busy } = await pendingDismissed(how);

      await finish(refusal(copy.errorCarrierManaged), () =>
        view.rerender(owner("tracking_assigned")),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorCarrierManaged);
      const dismiss = screen.getByRole("button", { name: copy.dismissRefusal });
      expect(busy.isConnected).toBe(false);
      expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(dismiss));
      expect(document.activeElement).not.toBe(document.body);
      expect(mocks.mark).toHaveBeenCalledTimes(1);

      fireEvent.click(dismiss);
      expect(document.activeElement).toBe(heading());
    },
  );

  it.each(["cancel", "escape"] as const)(
    "pending, dismissed with %s, focus moved to an unrelated control before the refusal settles: it stays there",
    async (how) => {
      const { finish, view } = await pendingDismissed(how);
      // `record webhook` is a control that survives the refresh (tracking_assigned)
      view.rerender(owner("tracking_assigned"));
      const other = screen.getByRole("button", { name: copy.recordWebhook });
      other.focus();
      expect(other).toHaveFocus();

      await finish(refusal(copy.errorCarrierManaged), () =>
        view.rerender(owner("tracking_assigned")),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorCarrierManaged);
      expect(screen.getByRole("button", { name: copy.dismissRefusal })).toBeInTheDocument();
      expect(document.activeElement).toBe(other);
      expect(mocks.mark).toHaveBeenCalledTimes(1);
    },
  );

  it("a refusal that leaves the status eligible (ordinary retry) still offers the trigger and the draft, with no Dismiss", async () => {
    const { finish } = deferredAction();
    const view = render(owner("packing_completed"));
    await openAndType();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    await finish(refusal(copy.errorNotAvailable), () => view.rerender(owner("packing_completed")));

    await body().findByRole("alert");
    expect(submitButton()).toBeEnabled();
    expect(field(copy.carrierName).value).toBe("Local Courier");
    fireEvent.click(body().getByRole("button", { name: copy.cancel }));
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: copy.dismissRefusal })).toBeNull();
    expect(screen.getByRole("button", { name: copy.markShipped })).toBeEnabled();
  });

  it("a status that changes with nothing open never conjures the dialog, and an idle one goes quietly", () => {
    const view = render(owner("tracking_assigned"));
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();

    view.rerender(owner("packing_completed"));
    expect(screen.getByRole("button", { name: copy.markShipped })).toBeInTheDocument();

    view.rerender(owner("tracking_assigned"));
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("the viewer rule is not moved to the client: without fulfillment:ship nothing mounts, whatever the status", () => {
    const view = render(owner("packing_completed", { canMarkShipped: false }));
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    view.rerender(owner("created", { canMarkShipped: false }));
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
  });
});
