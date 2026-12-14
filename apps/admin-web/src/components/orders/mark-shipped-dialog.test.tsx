import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FormState } from "@/lib/api/mutation";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { MarkShippedDialog } from "./mark-shipped-dialog";

const mocks = vi.hoisted(() => ({
  action: vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>(),
}));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  markFulfillmentShippedAction: (previous: FormState, formData: FormData) =>
    mocks.action(previous, formData),
}));

const body = () => within(document.body);
/** The accessible description collapses the blank line between paragraphs. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

function mount(t: Dictionary = en, props: { readonly fulfillmentOrderId?: string } = {}) {
  return render(
    <>
      <h2 id="stable-anchor" tabIndex={-1}>
        Fulfillment
      </h2>
      <MarkShippedDialog
        orderId="order-1"
        fulfillmentOrderId={props.fulfillmentOrderId ?? "ful-1"}
        focusAfterSuccessId="stable-anchor"
        t={t}
      />
    </>,
  );
}

const triggerName = (t: Dictionary = en) => t.fulfillmentLifecycle.markShipped;
const trigger = (t: Dictionary = en) => screen.getByRole("button", { name: triggerName(t) });

async function open(t: Dictionary = en) {
  fireEvent.click(trigger(t));
  return body().findByRole("dialog", { name: t.fulfillmentLifecycle.markShippedTitle });
}

const field = (label: string) => body().getByLabelText(label) as HTMLInputElement;
const carrier = (t: Dictionary = en) => field(t.fulfillmentLifecycle.carrierName);
const number = (t: Dictionary = en) => field(t.fulfillmentLifecycle.trackingNumber);
const link = (t: Dictionary = en) => field(t.fulfillmentLifecycle.trackingUrl);
const submitButton = (t: Dictionary = en) =>
  body().getByRole("button", { name: t.fulfillmentLifecycle.submit });
const cancelButton = (t: Dictionary = en) =>
  body().getByRole("button", { name: t.fulfillmentLifecycle.cancel });

function type(input: HTMLInputElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

function sentForm(call = 0): FormData {
  return mocks.action.mock.calls[call]?.[1] as FormData;
}

/** Requests a test left in flight; settled after the test so React's transition queue is clean for the next one. */
const inFlight: Array<(value: FormState) => void> = [];

beforeEach(() => {
  expect.hasAssertions();
  mocks.action.mockReset();
});
afterEach(async () => {
  await act(async () => {
    for (const resolve of inFlight.splice(0)) resolve({ status: "idle" });
    await Promise.resolve();
  });
  cleanup();
});

describe("MarkShippedDialog — a real, described Dialog", () => {
  it("opens a titled dialog described by the help and the honest stock note, focus on Cancel", async () => {
    mount();
    const dialog = await open();

    expect(dialog).toHaveAccessibleDescription(
      flat(
        `${en.fulfillmentLifecycle.markShippedHelp} ${en.fulfillmentLifecycle.markShippedStockNote}`,
      ),
    );
    await waitFor(() => expect(cancelButton()).toHaveFocus());
    expect(submitButton()).not.toHaveFocus();
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it("the stock note promises nothing synchronous and does not claim older shipments are corrected", () => {
    const note = en.fulfillmentLifecycle.markShippedStockNote;
    expect(note).toMatch(/background/i);
    expect(note).toMatch(/before this release are not corrected/i);
    expect(en.fulfillmentLifecycle.markShippedHelp).toMatch(/No carrier is contacted/);
    expect(en.fulfillmentLifecycle.markShippedHelp).toMatch(/no label is created/);
  });

  it("has the three optional fields; the link is a left-to-right url input, none is required", async () => {
    mount();
    await open();

    for (const input of [carrier(), number(), link()]) {
      expect(input).not.toBeRequired();
      expect(input.value).toBe("");
    }
    expect(link()).toHaveAttribute("type", "url");
    expect(link()).toHaveAttribute("dir", "ltr");
    expect(carrier()).toHaveAttribute("dir", "auto");
    expect(number()).toHaveAttribute("dir", "auto");
  });

  it("Escape closes it, dispatches nothing, and focus returns to the trigger", async () => {
    mount();
    const dialog = await open();

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger()).toHaveFocus());
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it("Cancel closes it, dispatches nothing, and focus returns to the trigger", async () => {
    mount();
    await open();

    fireEvent.click(cancelButton());

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger()).toHaveFocus());
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it("is modal: while it is open the page behind it is hidden from assistive technology", async () => {
    mount();
    expect(screen.getByRole("heading", { name: "Fulfillment" })).toBeInTheDocument();
    const dialog = await open();

    expect(dialog).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Fulfillment" })).toBeNull());
    expect(screen.getByText("Fulfillment")).toBeInTheDocument();
  });
});

describe("MarkShippedDialog — submitting", () => {
  it("with nothing typed dispatches once with the two ids and the UI version only (all three facts are optional)", async () => {
    mocks.action.mockResolvedValue({ status: "success" });
    mount();
    await open();

    fireEvent.click(submitButton());

    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    const data = sentForm();
    // Both ids and the UI version (stale-tab protection); none of the three optional facts.
    expect([...data.keys()].sort()).toEqual([
      "fulfillmentOrderId",
      "fulfillmentUiVersion",
      "orderId",
    ]);
    expect(data.get("fulfillmentUiVersion")).toBe("w3b1b2");
    expect(data.get("orderId")).toBe("order-1");
    expect(data.get("fulfillmentOrderId")).toBe("ful-1");
  });

  it("sends the trimmed facts it was given and omits the blank ones", async () => {
    mocks.action.mockResolvedValue({ status: "success" });
    mount();
    await open();
    type(carrier(), "  Local Courier  ");
    type(number(), "   ");
    type(link(), " https://c.example/t/1 ");

    fireEvent.click(submitButton());

    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    const data = sentForm();
    expect(data.get("carrierName")).toBe("Local Courier");
    expect(data.has("trackingNumber")).toBe(false);
    expect(data.get("trackingUrl")).toBe("https://c.example/t/1");
  });

  it("an unsafe link is refused on the field, focus goes to it, and nothing is dispatched", async () => {
    mount();
    await open();
    type(carrier(), "Bosta");
    type(link(), "javascript:alert(1)");

    fireEvent.click(submitButton());

    expect(mocks.action).not.toHaveBeenCalled();
    expect(link()).toHaveAttribute("aria-invalid", "true");
    expect(link()).toHaveFocus();
    expect(link()).toHaveAccessibleDescription(en.fulfillmentLifecycle.errorTrackingUrl);
    // the draft is untouched
    expect(carrier().value).toBe("Bosta");
    expect(link().value).toBe("javascript:alert(1)");
  });

  it("the first invalid field takes focus; each field shows its own message; editing clears only that one", async () => {
    mount();
    await open();
    type(carrier(), "c".repeat(101));
    type(link(), "ftp://x.example");

    fireEvent.click(submitButton());

    expect(mocks.action).not.toHaveBeenCalled();
    expect(carrier()).toHaveFocus();
    expect(carrier()).toHaveAccessibleDescription(
      en.fulfillmentLifecycle.errorFieldTooLong.replace("{max}", "100"),
    );
    expect(link()).toHaveAccessibleDescription(en.fulfillmentLifecycle.errorTrackingUrl);
    expect(number()).not.toHaveAttribute("aria-invalid");

    type(carrier(), "Bosta");
    expect(carrier()).not.toHaveAttribute("aria-invalid");
    expect(link()).toHaveAttribute("aria-invalid", "true");
  });

  it("an over-long number and link are caught with their limits (100 / 500)", async () => {
    mount();
    await open();
    type(number(), "n".repeat(101));
    type(link(), `https://x.example/${"u".repeat(500)}`);

    fireEvent.click(submitButton());

    expect(number()).toHaveAccessibleDescription(
      en.fulfillmentLifecycle.errorFieldTooLong.replace("{max}", "100"),
    );
    expect(link()).toHaveAccessibleDescription(
      en.fulfillmentLifecycle.errorFieldTooLong.replace("{max}", "500"),
    );
    expect(mocks.action).not.toHaveBeenCalled();
  });

  it("success: dispatched once, the dialog closes, 'Marked as shipped' is announced, the trigger is gone and focus lands on the stable anchor", async () => {
    mocks.action.mockResolvedValue({ status: "success" });
    mount();
    await open();

    fireEvent.click(submitButton());

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(mocks.action).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("status")).toHaveTextContent(
      en.fulfillmentLifecycle.markedShipped,
    );
    expect(screen.queryByRole("button", { name: triggerName() })).toBeNull();
    await waitFor(() => expect(screen.getByText("Fulfillment")).toHaveFocus());
  });
});

describe("MarkShippedDialog — a refused save keeps the draft", () => {
  const refusal: FormState = {
    status: "error",
    message: en.fulfillmentLifecycle.errorCarrierManaged,
    fieldErrors: {},
  };

  it("shows the refusal in the dialog as an alert, stays open, keeps every typed value, and focus stays usable", async () => {
    mocks.action.mockResolvedValue(refusal);
    mount();
    await open();
    type(carrier(), "Local Courier");
    type(number(), "TRK 9");
    type(link(), "https://c.example/9");

    fireEvent.click(submitButton());

    const alert = await body().findByRole("alert");
    expect(alert).toHaveTextContent(en.fulfillmentLifecycle.errorCarrierManaged);
    expect(body().getByRole("dialog")).toBeInTheDocument();
    expect(carrier().value).toBe("Local Courier");
    expect(number().value).toBe("TRK 9");
    expect(link().value).toBe("https://c.example/9");
    expect(submitButton()).toBeEnabled();
  });

  it("a second submit after a refusal sends the (possibly edited) draft again with a fresh dispatch", async () => {
    mocks.action.mockResolvedValueOnce(refusal).mockResolvedValueOnce({ status: "success" });
    mount();
    await open();
    type(carrier(), "Local Courier");

    fireEvent.click(submitButton());
    await body().findByRole("alert");
    type(carrier(), "Other Courier");
    fireEvent.click(submitButton());

    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(2));
    expect(sentForm(1).get("carrierName")).toBe("Other Courier");
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
  });

  it("closing and reopening after a refusal still shows the draft and the refusal", async () => {
    mocks.action.mockResolvedValue(refusal);
    mount();
    await open();
    type(number(), "TRK 9");
    fireEvent.click(submitButton());
    await body().findByRole("alert");

    fireEvent.click(cancelButton());
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    // the refusal is visible under the trigger while the dialog is closed
    expect(await screen.findByRole("alert")).toHaveTextContent(
      en.fulfillmentLifecycle.errorCarrierManaged,
    );

    await open();
    expect(number().value).toBe("TRK 9");
    expect(await body().findByRole("alert")).toHaveTextContent(
      en.fulfillmentLifecycle.errorCarrierManaged,
    );
  });

  it("field errors the server returns are shown on their fields, the first takes focus, the draft stays", async () => {
    mocks.action.mockResolvedValue({
      status: "error",
      message: en.formErrors.invalid,
      fieldErrors: { trackingUrl: en.formErrors.invalid },
    });
    mount();
    await open();
    type(link(), "https://c.example/9");

    fireEvent.click(submitButton());

    await waitFor(() => expect(link()).toHaveAttribute("aria-invalid", "true"));
    await waitFor(() => expect(link()).toHaveFocus());
    expect(link()).toHaveAccessibleDescription(en.formErrors.invalid);
    expect(link().value).toBe("https://c.example/9");
  });

  it("every custom refusal code reaches the merchant as its own sentence (the dialog shows what the action returns)", async () => {
    for (const key of [
      "errorProviderUnavailable",
      "errorCarrierManaged",
      "errorAlreadyShipped",
      "errorNotShippable",
      "errorPaymentRefunded",
      "errorOrderNotOpen",
      "errorNotAvailable",
    ] as const) {
      mocks.action.mockReset();
      mocks.action.mockResolvedValue({
        status: "error",
        message: en.fulfillmentLifecycle[key],
        fieldErrors: {},
      });
      const view = mount();
      await open();
      fireEvent.click(submitButton());
      expect(await body().findByRole("alert")).toHaveTextContent(en.fulfillmentLifecycle[key]);
      view.unmount();
      cleanup();
    }
  });
});

describe("MarkShippedDialog — the in-flight request is owned outside the dialog", () => {
  function pendingAction() {
    let settle: (value: FormState) => void = () => undefined;
    mocks.action.mockImplementation(
      () =>
        new Promise<FormState>((resolve) => {
          settle = resolve;
          inFlight.push(resolve);
        }),
    );
    return {
      settle: (value: FormState) =>
        act(async () => {
          settle(value);
          await Promise.resolve();
        }),
    };
  }

  it("pending: no second dispatch; the submit button is disabled and reads the in-flight copy", async () => {
    pendingAction();
    mount();
    await open();

    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    const busy = await body().findByRole("button", { name: en.fulfillmentLifecycle.submitting });
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    fireEvent.submit(busy.closest("form") as HTMLFormElement);
    expect(mocks.action).toHaveBeenCalledTimes(1);
  });

  it("two synchronous submits dispatch exactly once", async () => {
    pendingAction();
    mount();
    await open();
    const form = submitButton().closest("form") as HTMLFormElement;

    fireEvent.submit(form);
    fireEvent.submit(form);

    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
  });

  it("pending: Escape and Cancel still close the dialog, the request is not cancelled, the trigger refuses a second one", async () => {
    const { settle } = pendingAction();
    mount();
    const dialog = await open();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    const reopen = screen.getByRole("button", { name: en.fulfillmentLifecycle.submitting });
    expect(reopen).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(reopen);
    expect(body().queryByRole("dialog")).toBeNull();
    expect(mocks.action).toHaveBeenCalledTimes(1);

    await settle({ status: "success" });
    expect(await screen.findByRole("status")).toHaveTextContent(
      en.fulfillmentLifecycle.markedShipped,
    );
    expect(body().queryByRole("dialog")).toBeNull();
    expect(mocks.action).toHaveBeenCalledTimes(1);
  });

  it("pending then dismissed: completing successfully while closed moves focus to the stable anchor before the action UI goes", async () => {
    const { settle } = pendingAction();
    mount();
    await open();
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    fireEvent.click(cancelButton());
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());

    await settle({ status: "success" });

    await waitFor(() => expect(screen.getByText("Fulfillment")).toHaveFocus());
    expect(screen.queryByRole("button", { name: triggerName() })).toBeNull();
  });

  it("pending then dismissed: a refusal while closed is shown under the trigger and the draft is kept for a retry", async () => {
    const { settle } = pendingAction();
    mount();
    await open();
    type(carrier(), "Local Courier");
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.action).toHaveBeenCalledTimes(1));
    fireEvent.click(cancelButton());
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());

    await settle({
      status: "error",
      message: en.fulfillmentLifecycle.errorAlreadyShipped,
      fieldErrors: {},
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      en.fulfillmentLifecycle.errorAlreadyShipped,
    );
    expect(trigger()).not.toHaveAttribute("aria-disabled");
    await open();
    expect(carrier().value).toBe("Local Courier");
  });

  it("completion is scoped to the dialog that dispatched: a sibling for another fulfillment is untouched", async () => {
    mocks.action.mockResolvedValue({ status: "success" });
    render(
      <>
        <h2 id="anchor-a" tabIndex={-1}>
          A
        </h2>
        <section aria-label="first">
          <MarkShippedDialog
            orderId="order-1"
            fulfillmentOrderId="ful-1"
            focusAfterSuccessId="anchor-a"
            t={en}
          />
        </section>
        <section aria-label="second">
          <MarkShippedDialog
            orderId="order-2"
            fulfillmentOrderId="ful-2"
            focusAfterSuccessId="anchor-a"
            t={en}
          />
        </section>
      </>,
    );
    const first = within(screen.getByRole("region", { name: "first" }));
    const second = within(screen.getByRole("region", { name: "second" }));

    fireEvent.click(first.getByRole("button", { name: triggerName() }));
    fireEvent.click(await body().findByRole("button", { name: en.fulfillmentLifecycle.submit }));

    await waitFor(() => expect(first.queryByRole("button", { name: triggerName() })).toBeNull());
    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(mocks.action).toHaveBeenCalledTimes(1);
    expect(sentForm().get("fulfillmentOrderId")).toBe("ful-1");
    expect(second.getByRole("button", { name: triggerName() })).toBeEnabled();
    expect(second.queryByRole("status")).toBeNull();
  });
});

describe("MarkShippedDialog — Arabic, RTL and the brand", () => {
  it("renders the Arabic copy (title, fields, help, stock note, buttons) and keeps the link left-to-right", async () => {
    mount(ar);
    fireEvent.click(trigger(ar));
    const dialog = await body().findByRole("dialog", {
      name: ar.fulfillmentLifecycle.markShippedTitle,
    });

    expect(dialog).toHaveAccessibleDescription(
      flat(
        `${ar.fulfillmentLifecycle.markShippedHelp} ${ar.fulfillmentLifecycle.markShippedStockNote}`,
      ),
    );
    expect(carrier(ar)).toBeInTheDocument();
    expect(number(ar)).toBeInTheDocument();
    expect(link(ar)).toHaveAttribute("dir", "ltr");
    expect(cancelButton(ar)).toBeInTheDocument();
    expect(submitButton(ar)).toBeInTheDocument();
    for (const forbidden of ["Mark as shipped", "Carrier (optional)", "Tracking link"]) {
      expect(dialog.textContent).not.toContain(forbidden);
    }
  });

  it("Arabic validation messages carry the limit as a number inside the sentence", async () => {
    mount(ar);
    fireEvent.click(trigger(ar));
    await body().findByRole("dialog");
    type(carrier(ar), "c".repeat(101));
    fireEvent.click(submitButton(ar));
    expect(carrier(ar)).toHaveAccessibleDescription(
      ar.fulfillmentLifecycle.errorFieldTooLong.replace("{max}", "100"),
    );
  });

  it("uses no physical left/right utility classes (RTL-safe) in the rendered dialog", async () => {
    mount();
    const dialog = await open();
    const html = document.body.innerHTML;
    expect(html).not.toMatch(/class="[^"]*\b(ml|mr|pl|pr|left|right|text-left|text-right)-/);
    expect(dialog).toBeInTheDocument();
  });
});
