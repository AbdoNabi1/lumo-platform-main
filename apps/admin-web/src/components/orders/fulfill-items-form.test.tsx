import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { CreateFulfillmentFormState } from "@/app/orders/[orderId]/fulfillment/actions";
import { FULFILLMENT_UI_VERSION } from "@/lib/fulfillment/ui-version";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { FulfillItemsForm, type FulfillFormLine } from "./fulfill-items-form";

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
const action =
  vi.fn<
    (
      previous: CreateFulfillmentFormState,
      formData: FormData,
    ) => Promise<CreateFulfillmentFormState>
  >();
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  createFulfillmentAction: (previous: CreateFulfillmentFormState, formData: FormData) =>
    action(previous, formData),
}));

const copy = en.fulfilItemsForm;
const LINES: FulfillFormLine[] = [
  {
    orderItemRef: "a",
    productRef: "product-a",
    variantRef: "variant-a",
    name: "Shirt",
    variantTitle: "Red",
    remaining: 3,
  },
  {
    orderItemRef: "b",
    productRef: "product-b",
    variantRef: null,
    name: "Hat",
    variantTitle: null,
    remaining: 2,
  },
];
const inFlight: Array<(value: CreateFulfillmentFormState) => void> = [];

const qty = (name: string) =>
  screen.getByLabelText(copy.quantityLabel.replace("{name}", name)) as HTMLInputElement;
const open = (label: string = copy.open) =>
  fireEvent.click(screen.getByRole("button", { name: label }));
const submit = () => fireEvent.click(screen.getByRole("button", { name: copy.submit }));
const sent = (index = 0) => action.mock.calls[index]?.[1] as FormData;

function mount(lines: readonly FulfillFormLine[] = LINES, t = en) {
  render(<FulfillItemsForm orderId="order-1" lines={lines} t={t} />);
  open(t.fulfilItemsForm.open);
}

beforeEach(() => {
  expect.hasAssertions();
  push.mockReset();
  action.mockReset();
});
afterEach(async () => {
  await act(async () => {
    for (const resolve of inFlight.splice(0)) resolve({ status: "idle" });
    await Promise.resolve();
  });
  cleanup();
});

describe("FulfillItemsForm — quantities per line", () => {
  it("every line starts at the server's remaining number, never above it", () => {
    mount();
    expect(qty("Shirt").value).toBe("3");
    expect(qty("Hat").value).toBe("2");
    expect(screen.getByText(copy.selectedUnits.replace("{count}", "5"))).toBeInTheDocument();
    expect(screen.getByText(copy.ofRemaining.replace("{remaining}", "3"))).toBeInTheDocument();
    // the + stepper is spent at max, the − stepper at 0
    const increase = screen.getAllByRole("button", { name: copy.increase });
    expect(increase[0]).toBeDisabled();
    fireEvent.change(qty("Shirt"), { target: { value: "0" } });
    expect(screen.getAllByRole("button", { name: copy.decrease })[0]).toBeDisabled();
    expect(screen.getAllByRole("button", { name: copy.increase })[0]).not.toBeDisabled();
  });

  it("the steppers move one unit within 0..remaining", () => {
    mount();
    fireEvent.click(screen.getAllByRole("button", { name: copy.decrease })[0] as HTMLElement);
    fireEvent.click(screen.getAllByRole("button", { name: copy.decrease })[0] as HTMLElement);
    expect(qty("Shirt").value).toBe("1");
    fireEvent.click(screen.getAllByRole("button", { name: copy.increase })[0] as HTMLElement);
    expect(qty("Shirt").value).toBe("2");
    expect(screen.getByText(copy.selectedUnits.replace("{count}", "4"))).toBeInTheDocument();
  });

  it("submits the chosen quantities with the UI version and the partial marker; a zero line is omitted entirely", async () => {
    action.mockResolvedValue({ status: "success", fulfillmentOrderId: "ful-new" });
    mount();
    fireEvent.change(qty("Shirt"), { target: { value: "2" } });
    fireEvent.change(qty("Hat"), { target: { value: "0" } });

    submit();

    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    const form = sent();
    expect(form.get("orderRef")).toBe("order-1");
    expect(form.get("fulfillmentUiVersion")).toBe(FULFILLMENT_UI_VERSION);
    expect(form.get("partial")).toBe("1");
    expect(form.getAll("includeItem")).toEqual(["a"]);
    expect(form.get("quantity_a")).toBe("2");
    expect(form.get("productRef_a")).toBe("product-a");
    expect(form.get("orderItemRef_a")).toBe("a");
    expect(form.get("variantRef_a")).toBe("variant-a");
    // the omitted line leaves no field behind at all
    expect([...form.keys()].filter((key) => key.endsWith("_b"))).toEqual([]);
    // navigation uses the id the action returned
    await waitFor(() => expect(push).toHaveBeenCalledWith("/orders/order-1/fulfillments/ful-new"));
  });

  it("an empty selection is a VISIBLE validation error: nothing is dispatched, focus goes to a quantity", async () => {
    mount();
    fireEvent.change(qty("Shirt"), { target: { value: "0" } });
    fireEvent.change(qty("Hat"), { target: { value: "0" } });

    submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(copy.nothingSelected);
    expect(action).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(qty("Shirt"));
  });

  it.each(["", "abc", "-1", "2.5", "99", "1e2", "٣"])(
    "a quantity of %j is refused beside its field (aria-invalid, described) before any dispatch",
    (text) => {
      mount();
      fireEvent.change(qty("Shirt"), { target: { value: text } });

      submit();

      const input = qty("Shirt");
      expect(input).toHaveAttribute("aria-invalid", "true");
      const message = document.getElementById(input.getAttribute("aria-describedby") ?? "");
      expect(message).toHaveTextContent(copy.quantityInvalid.replace("{max}", "3"));
      expect(document.activeElement).toBe(input);
      expect(action).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: "1" } });
      expect(input).not.toHaveAttribute("aria-invalid");
    },
  );

  it("a refused create keeps every quantity the merchant chose, and the retry sends the SAME draft", async () => {
    action.mockResolvedValue({ status: "error", message: "refused", fieldErrors: {} });
    mount();
    fireEvent.change(qty("Shirt"), { target: { value: "1" } });
    fireEvent.change(qty("Hat"), { target: { value: "2" } });

    submit();
    expect(await screen.findByText("refused")).toBeInTheDocument();
    expect(qty("Shirt").value).toBe("1");
    expect(qty("Hat").value).toBe("2");
    expect(push).not.toHaveBeenCalled();

    action.mockResolvedValue({ status: "success", fulfillmentOrderId: "ful-2" });
    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(sent(1).getAll("includeItem")).toEqual(["a", "b"]);
    expect(sent(1).get("quantity_a")).toBe("1");
    expect(sent(1).get("quantity_b")).toBe("2");
  });

  it("a retry pressed the moment the refusal appears is sent, never silently ignored", async () => {
    action.mockResolvedValueOnce({ status: "error", message: "refused", fieldErrors: {} });
    action.mockResolvedValue({ status: "success", fulfillmentOrderId: "ful-2" });
    mount();
    let pressed = false;
    const observer = new MutationObserver(() => {
      const button = screen.queryByRole("button", { name: copy.submit });
      if (pressed || button === null || screen.queryByText("refused") === null) return;
      pressed = true;
      button.click();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });

    submit();
    try {
      await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    } finally {
      observer.disconnect();
    }
    expect(pressed).toBe(true);
    expect(action).toHaveBeenCalledTimes(2);
  });

  describe("after a creation, this form creates nothing more until it is closed", () => {
    const created = { status: "success", fulfillmentOrderId: "ful-1" } as const;
    const submitButton = () =>
      screen.getByRole("button", { name: copy.submit }) as HTMLButtonElement;
    /** A press the way a person or Enter makes it: the button, and the form behind a disabled button. */
    const pressAgain = async () => {
      await act(async () => {
        submitButton().click();
        submitButton().form!.requestSubmit();
      });
    };
    /** Shirt 1 of 3 and no Hat, submitted; the answer is still out. */
    async function submitOneShirt() {
      action.mockImplementation(
        () =>
          new Promise<CreateFulfillmentFormState>((resolve) => {
            inFlight.push(resolve);
          }),
      );
      const view = render(<FulfillItemsForm orderId="order-1" lines={LINES} t={en} />);
      open();
      fireEvent.change(qty("Shirt"), { target: { value: "1" } });
      fireEvent.change(qty("Hat"), { target: { value: "0" } });
      submit();
      await screen.findByRole("button", { name: copy.submitting });
      return view;
    }
    const succeed = async () => {
      await act(async () => inFlight.shift()!(created));
      await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    };
    /** The host's refresh after the creation: less remains, and there is still capacity. */
    const refreshed = LINES.map((line) =>
      line.orderItemRef === "a" ? { ...line, remaining: 2 } : line,
    );

    it("ignores a press made the instant the success shows", async () => {
      await submitOneShirt();
      let pressed = false;
      const observer = new MutationObserver(() => {
        const button = screen.queryByRole<HTMLButtonElement>("button", { name: copy.submit });
        if (pressed || button === null) return;
        pressed = true;
        button.click();
        button.form!.requestSubmit();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      inFlight.shift()!(created);
      try {
        await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      } finally {
        observer.disconnect();
      }
      await act(async () => undefined);
      expect(pressed).toBe(true);
      expect(action).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(1);
    });

    it("ignores a press while the navigation is slow", async () => {
      await submitOneShirt();
      await succeed();
      await pressAgain();
      expect(action).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledTimes(1);
    });

    it.each(["the instant it shows", "while the navigation is slow"])(
      "ignores a press %s once the refreshed offer still has capacity",
      async (when) => {
        const view = await submitOneShirt();
        view.rerender(<FulfillItemsForm orderId="order-1" lines={refreshed} t={en} />);
        let observer: MutationObserver | null = null;
        if (when === "the instant it shows") {
          let pressed = false;
          observer = new MutationObserver(() => {
            const button = screen.queryByRole<HTMLButtonElement>("button", { name: copy.submit });
            if (pressed || button === null) return;
            pressed = true;
            button.form!.requestSubmit();
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          inFlight.shift()!(created);
          await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
          observer.disconnect();
          await act(async () => undefined);
        } else {
          await succeed();
          await pressAgain();
        }
        // both lines now offer two
        expect(screen.getAllByText(copy.ofRemaining.replace("{remaining}", "2"))).toHaveLength(2);
        expect(action).toHaveBeenCalledTimes(1);
        expect(push).toHaveBeenCalledTimes(1);
      },
    );

    it("locks the whole form, and leaves closing it open", async () => {
      await submitOneShirt();
      await succeed();
      expect(submitButton()).toBeDisabled();
      expect(qty("Shirt")).toBeDisabled();
      expect(qty("Hat")).toBeDisabled();
      for (const stepper of [copy.increase, copy.decrease]) {
        for (const button of screen.getAllByRole("button", { name: stepper })) {
          expect(button).toBeDisabled();
        }
      }
      expect(screen.getByRole("button", { name: copy.cancel })).toBeEnabled();
    });

    it("starts a new creation only after Cancel and reopening", async () => {
      await submitOneShirt();
      await succeed();
      fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
      open();
      expect(qty("Shirt")).toBeEnabled();
      await act(async () => submit());
      expect(action).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: copy.submitting })).toBeInTheDocument();
    });
  });

  it("one request at a time: a second submit while the first is pending is ignored", async () => {
    action.mockImplementation(
      () =>
        new Promise<CreateFulfillmentFormState>((resolve) => {
          inFlight.push(resolve);
        }),
    );
    mount();

    submit();
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    const form = screen
      .getByRole("button", { name: copy.submitting })
      .closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);

    expect(action).toHaveBeenCalledTimes(1);
    expect(qty("Shirt")).toBeDisabled();
  });

  it("Cancel closes the form and hands focus back to the control that opened it", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: copy.cancel }));
    const toggle = await screen.findByRole("button", { name: copy.open });
    await waitFor(() => expect(toggle).toHaveFocus());
    expect(screen.queryByLabelText(copy.quantityLabel.replace("{name}", "Shirt"))).toBeNull();
  });

  it("renders in Arabic and keeps product names in bdi", () => {
    mount(LINES, ar as typeof en);
    expect(screen.getByRole("button", { name: ar.fulfilItemsForm.submit })).toBeInTheDocument();
    expect(screen.getByText("Shirt").tagName).toBe("BDI");
    expect(ar.fulfilItemsForm.title).not.toBe(en.fulfilItemsForm.title);
  });
});
