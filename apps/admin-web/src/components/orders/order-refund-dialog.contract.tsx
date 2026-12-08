import { describe, expect, it, type Mock } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

/**
 * The refund-confirmation contract (wave 3b-1a fix round 1, I1) that BOTH entry points — the order
 * header's Refund and the Advanced section's Refund — must meet. Each entry point's test file mocks
 * `@/app/orders/actions`, hands its `refundOrderAction` mock and a `mount` here, and gets the same
 * assertions: everything is read from `document.body` (the dialog is portalled).
 */
export interface RefundEntryPoint {
  /** Renders the entry point with `t`; the order id must be `order-1`. */
  readonly mount: (t: Dictionary) => void;
  /** The trigger's accessible name. */
  readonly trigger: (t: Dictionary) => string;
  /** The exact description the dialog must carry. */
  readonly description: (t: Dictionary) => string;
  readonly action: Mock;
}

const body = () => within(document.body);
/** The accessible description collapses the blank line between paragraphs. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

export function describeRefundDialogContract(name: string, entry: RefundEntryPoint) {
  const { action } = entry;

  function open(t: Dictionary = en) {
    entry.mount(t);
    const trigger = screen.getByRole("button", { name: entry.trigger(t) });
    fireEvent.click(trigger);
    return trigger;
  }
  const titled = (t: Dictionary = en) =>
    body().findByRole("dialog", { name: t.orderRefundDialog.title });
  const confirmButton = (t: Dictionary = en) =>
    body().getByRole("button", { name: t.orderRefundDialog.confirm });
  /** The confirm button while the refund is in flight: it reads "Refunding…". */
  const pendingButton = () => body().getByRole("button", { name: en.orderLifecycle.refunding });
  const cancelButton = (t: Dictionary = en) =>
    body().getByRole("button", { name: t.orderRefundDialog.cancel });

  describe(`${name} — the refund confirmation is a real Dialog`, () => {
    it("opens a titled dialog whose description is the warning, with focus on Cancel", async () => {
      expect.hasAssertions();
      open();

      const dialog = await titled();
      expect(dialog).toHaveAccessibleDescription(flat(entry.description(en)));
      await waitFor(() => expect(cancelButton()).toHaveFocus());
      expect(confirmButton()).not.toHaveFocus();
      expect(action).not.toHaveBeenCalled();
    });

    it("Escape closes it, dispatches nothing, and focus returns to the trigger", async () => {
      expect.hasAssertions();
      const trigger = open();
      const dialog = await titled();

      fireEvent.keyDown(dialog, { key: "Escape" });

      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      expect(trigger).toBeInTheDocument();
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(action).not.toHaveBeenCalled();
    });

    it("Cancel closes it, dispatches nothing, and focus returns to the trigger", async () => {
      expect.hasAssertions();
      const trigger = open();
      await titled();

      fireEvent.click(cancelButton());

      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(action).not.toHaveBeenCalled();
    });

    it("confirming dispatches the refund once for the order, then the dialog is gone", async () => {
      expect.hasAssertions();
      action.mockResolvedValue({ status: "success" });
      open();
      await titled();

      fireEvent.click(confirmButton());

      await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
      expect((action.mock.calls[0]?.[1] as FormData).get("orderId")).toBe("order-1");
      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      expect(action).toHaveBeenCalledTimes(1);
    });

    it("pending: no second dispatch, Cancel and Escape still close it, settling reopens nothing", async () => {
      expect.hasAssertions();
      let settle: (value: unknown) => void = () => undefined;
      action.mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      const trigger = open();
      const dialog = await titled();

      fireEvent.click(confirmButton());
      await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(pendingButton()).toBeDisabled());
      // Repeated activation cannot dispatch a second refund.
      fireEvent.click(pendingButton());
      expect(action).toHaveBeenCalledTimes(1);

      // Escape closes the dialog while the refund is in flight; the refund is not cancelled.
      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(trigger).toHaveAttribute("aria-disabled", "true");

      // The trigger does not reopen a dialog for a second refund while one is pending.
      fireEvent.click(trigger);
      expect(body().queryByRole("dialog")).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);

      // Completion closes/reopens nothing.
      act(() => {
        settle({ status: "success" });
      });
      await waitFor(() => expect(trigger).not.toHaveAttribute("aria-disabled"));
      expect(body().queryByRole("dialog")).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
    });

    it("pending: Cancel closes the dialog and the refund still completes without reopening it", async () => {
      expect.hasAssertions();
      let settle: (value: unknown) => void = () => undefined;
      action.mockImplementation(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      const trigger = open();
      await titled();

      fireEvent.click(confirmButton());
      await waitFor(() => expect(pendingButton()).toBeDisabled());
      fireEvent.click(cancelButton());

      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      act(() => {
        settle({ status: "success" });
      });
      await waitFor(() => expect(trigger).not.toHaveAttribute("aria-disabled"));
      expect(body().queryByRole("dialog")).toBeNull();
      expect(action).toHaveBeenCalledTimes(1);
    });

    it("a refusal is shown under the trigger, outside the dialog, which is closed", async () => {
      expect.hasAssertions();
      action.mockResolvedValue({ status: "error", message: "Cannot refund", fieldErrors: {} });
      open();
      await titled();

      fireEvent.click(confirmButton());

      await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
      expect(await body().findByRole("alert")).toHaveTextContent("Cannot refund");
    });

    it("renders in Arabic from ar.orderRefundDialog", async () => {
      expect.hasAssertions();
      open(ar);

      const dialog = await titled(ar);
      expect(dialog).toHaveAccessibleDescription(flat(entry.description(ar)));
      expect(
        within(dialog).getByRole("button", { name: ar.orderRefundDialog.cancel }),
      ).toBeVisible();
      expect(
        within(dialog).getByRole("button", { name: ar.orderRefundDialog.confirm }),
      ).toBeVisible();
      expect(within(dialog).queryByText(en.orderRefundDialog.title)).toBeNull();
    });
  });
}
