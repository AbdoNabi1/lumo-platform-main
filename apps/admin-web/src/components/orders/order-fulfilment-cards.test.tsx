import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FulfillmentDetailDto } from "@/lib/api/fulfillment";
import type { FormState } from "@/lib/api/mutation";
import { fulfillmentDto, LINE_A, LINE_B } from "@/lib/fulfillment/test-fixtures";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

// Wave 3b-1b-2 (R7): the REAL cards + the REAL per-fulfilment owners + the REAL dialog + a deferred
// (mocked) server action. The order page re-renders the section after every outcome — refusals included — with
// a refreshed list (a fulfilment may be appended, the read may fail); an open dialog must survive that.
const mocks = vi.hoisted(() => ({
  mark: vi.fn<(previous: FormState, formData: FormData) => Promise<FormState>>(),
}));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  markFulfillmentShippedAction: (previous: FormState, formData: FormData) =>
    mocks.mark(previous, formData),
}));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));

const { OrderFulfilmentCards } = await import("./order-fulfilment-cards");
const { ORDER_FULFILLMENT_HEADING_ID } = await import("./order-fulfillment-heading");
type CardsProps = Parameters<typeof OrderFulfilmentCards>[0];

const copy = en.fulfillmentLifecycle;
const body = () => within(document.body);
const inFlight: Array<(value: FormState) => void> = [];

const F1 = fulfillmentDto({ id: "ful-1", status: "packing_completed", quantityClass: "allocated" });
const F2 = fulfillmentDto({
  id: "ful-2",
  status: "confirmed",
  quantityClass: "allocated",
  items: [{ productRef: LINE_B.productId, quantity: 2, orderItemRef: "b" }],
});

function props(overrides: Partial<CardsProps> = {}): CardsProps {
  return {
    orderId: "order-1",
    list: { kind: "ok", fulfillments: [F1, F2] },
    lines: [LINE_A, LINE_B],
    canShip: true,
    orderAllowsShipping: true,
    t: en,
    locale: "en",
    ...overrides,
  };
}

function Page(p: CardsProps) {
  return (
    <>
      <h2 id={ORDER_FULFILLMENT_HEADING_ID} tabIndex={-1}>
        Fulfillment
      </h2>
      <button type="button">Elsewhere</button>
      <OrderFulfilmentCards {...p} />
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
    /** Settles the action AND re-renders the page with the refreshed server data in ONE act. */
    finish: (result: FormState, refresh: () => void) =>
      act(async () => {
        settle(result);
        refresh();
        await Promise.resolve();
      }),
  };
}

const refusal = (message: string): FormState => ({ status: "error", message, fieldErrors: {} });
const cardOf = (title: string) =>
  screen.getByRole("heading", { name: title }).closest("li") as HTMLElement;
const heading = () => document.getElementById(ORDER_FULFILLMENT_HEADING_ID);
const field = (label: string) => body().getByLabelText(label) as HTMLInputElement;
const submitButton = () => body().getByRole("button", { name: copy.submit });
const triggerIn = (card: HTMLElement) =>
  within(card).getByRole("button", { name: copy.markShipped });

async function openOn(card: HTMLElement) {
  fireEvent.click(triggerIn(card));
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

describe("OrderFulfilmentCards — one card per fulfilment, history included", () => {
  it("lists every fulfilment oldest-first with its status, class, items × qty named from the order's lines", () => {
    render(<Page {...props()} />);

    const first = cardOf("Fulfillment 1");
    const second = cardOf("Fulfillment 2");
    expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(first).getByText("Product a")).toBeInTheDocument();
    expect(within(first).getByText("2")).toBeInTheDocument();
    expect(within(second).getByText("Product b")).toBeInTheDocument();
    expect(within(first).getByText(en.fulfillmentCard.classes.allocated)).toBeInTheDocument();
    expect(within(first).getByRole("link", { name: en.fulfillmentCard.manage })).toHaveAttribute(
      "href",
      "/orders/order-1/fulfillments/ful-1",
    );
    // the per-fulfilment owners are embedded in their cards, not the legacy "Ship it yourself" card
    expect(screen.queryByText(copy.orderCardTitle)).toBeNull();
    expect(within(second).getByRole("link", { name: en.fulfillmentCard.manage })).toHaveAttribute(
      "href",
      "/orders/order-1/fulfillments/ful-2",
    );
  });

  it("shows carrier and tracking inside <bdi dir=auto>, the shipped date, and a failed card's note + retry-or-cancel link", () => {
    const shipped = fulfillmentDto({
      id: "ful-3",
      status: "shipment_dispatched",
      quantityClass: "shipped",
      carrier: "Bosta بوسطة",
      trackingNumber: "TRK-77",
      dispatchedAt: "2026-12-01T10:00:00.000Z",
    });
    const failed = fulfillmentDto({ id: "ful-4", status: "failed", quantityClass: "allocated" });
    render(<Page {...props({ list: { kind: "ok", fulfillments: [shipped, failed] } })} />);

    const card = cardOf("Fulfillment 1");
    const carrier = within(card).getByText("Bosta بوسطة");
    expect(carrier.tagName).toBe("BDI");
    expect(carrier).toHaveAttribute("dir", "auto");
    expect(within(card).getByText("TRK-77").tagName).toBe("BDI");
    expect(within(card).getByText(en.fulfillmentCard.classes.shipped)).toBeInTheDocument();
    expect(within(card).getByText(/^Shipped /)).toBeInTheDocument();

    const failedCard = cardOf("Fulfillment 2");
    expect(within(failedCard).getByRole("note")).toHaveTextContent(en.fulfillmentCard.failedNote);
    expect(
      within(failedCard).getByRole("link", { name: en.fulfillmentCard.retryOrCancel }),
    ).toHaveAttribute("href", "/orders/order-1/fulfillments/ful-4");
  });

  it("cancelled history is a read-only card (no hand-off) and a closed card prints its HISTORICAL delivery date with the shipped class", () => {
    const cancelled = fulfillmentDto({
      id: "ful-5",
      status: "cancelled",
      quantityClass: "released",
    });
    const closed = fulfillmentDto({
      id: "ful-6",
      status: "closed",
      quantityClass: "shipped",
      deliveredAt: "2026-11-20T10:00:00.000Z",
    });
    render(<Page {...props({ list: { kind: "ok", fulfillments: [cancelled, closed] } })} />);

    const cancelledCard = cardOf("Fulfillment 1");
    expect(
      within(cancelledCard).getByText(en.fulfillmentCard.classes.released),
    ).toBeInTheDocument();
    expect(within(cancelledCard).queryByRole("button", { name: copy.markShipped })).toBeNull();

    const closedCard = cardOf("Fulfillment 2");
    expect(within(closedCard).getByText(en.fulfillmentCard.classes.shipped)).toBeInTheDocument();
    expect(within(closedCard).getByText(/earlier record/)).toBeInTheDocument();
    expect(within(closedCard).queryByRole("button", { name: copy.markShipped })).toBeNull();
  });

  it("a legacy ref-less item is named by its product and marked legacy, with the stored quantity", () => {
    const legacy: FulfillmentDetailDto = fulfillmentDto({
      id: "ful-7",
      items: [{ productRef: LINE_B.productId, quantity: 1 }],
    });
    render(<Page {...props({ list: { kind: "ok", fulfillments: [legacy] } })} />);
    const card = cardOf("Fulfillment 1");
    expect(within(card).getByText("Product b")).toBeInTheDocument();
    expect(within(card).getByText(en.fulfillmentCard.legacyItem)).toBeInTheDocument();
  });

  it("offers Mark as shipped only to staff who may ship, only before a carrier label, and never on an order that can't ship", () => {
    const view = render(
      <Page
        {...props({
          list: {
            kind: "ok",
            fulfillments: [F1, fulfillmentDto({ id: "ful-8", status: "tracking_assigned" })],
          },
        })}
      />,
    );
    expect(
      within(cardOf("Fulfillment 1")).getByRole("button", { name: copy.markShipped }),
    ).toBeInTheDocument();
    expect(
      within(cardOf("Fulfillment 2")).queryByRole("button", { name: copy.markShipped }),
    ).toBeNull();

    view.rerender(<Page {...props({ canShip: false })} />);
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    view.rerender(<Page {...props({ orderAllowsShipping: false })} />);
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    // the cards themselves stay: reading is not shipping
    expect(cardOf("Fulfillment 1")).toBeInTheDocument();
  });

  it("an empty successful list renders nothing; a 403 and a failed read are their own explicit states, never an empty list", () => {
    const empty = render(<Page {...props({ list: { kind: "ok", fulfillments: [] } })} />);
    expect(screen.queryByText(en.orderPage.fulfilmentsTitle)).toBeNull();
    empty.unmount();

    const forbidden = render(<Page {...props({ list: { kind: "forbidden" } })} />);
    expect(screen.getByRole("note")).toHaveTextContent(en.orderPage.fulfilmentsForbidden);
    expect(screen.queryByRole("listitem")).toBeNull();
    forbidden.unmount();

    render(<Page {...props({ list: { kind: "unavailable" } })} />);
    expect(screen.getByRole("note")).toHaveTextContent(en.orderPage.fulfilmentsUnavailable);
  });

  it("renders in Arabic with the localized class and the carrier in bdi", () => {
    const shipped = fulfillmentDto({
      id: "ful-9",
      status: "shipment_dispatched",
      quantityClass: "shipped",
      carrier: "Bosta",
    });
    render(
      <Page
        {...props({
          t: ar as Dictionary,
          locale: "ar",
          list: { kind: "ok", fulfillments: [shipped] },
        })}
      />,
    );
    expect(screen.getByText(ar.fulfillmentCard.classes.shipped)).toBeInTheDocument();
    expect(screen.getByText("Bosta").tagName).toBe("BDI");
    expect(ar.fulfillmentCard.classes.shipped).not.toBe(en.fulfillmentCard.classes.shipped);
  });
});

describe("per-fulfilment owners (deferred writes, real dialog)", () => {
  it("two owners: the dialog opened on the SECOND card writes to the second fulfilment", async () => {
    deferredAction();
    render(<Page {...props()} />);

    await openOn(cardOf("Fulfillment 2"));
    fireEvent.click(submitButton());

    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));
    const form = mocks.mark.mock.calls[0]?.[1] as FormData;
    expect(form.get("fulfillmentOrderId")).toBe("ful-2");
    expect(form.get("orderId")).toBe("order-1");
    expect(form.get("fulfillmentUiVersion")).toBe("w3b1b2");
  });

  it("a refresh that appends a NEW fulfilment and re-sorts the list does not retarget the open dialog, its draft or its retry", async () => {
    const { finish } = deferredAction();
    const view = render(<Page {...props()} />);
    await openOn(cardOf("Fulfillment 1"));
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    const created = fulfillmentDto({ id: "ful-new", status: "created" });
    await finish(refusal(copy.errorNotAvailable), () =>
      // a concurrently created fulfilment now sorts BEFORE the one the dialog belongs to
      view.rerender(<Page {...props({ list: { kind: "ok", fulfillments: [created, F1, F2] } })} />),
    );

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorNotAvailable);
    expect(field(copy.carrierName).value).toBe("Local Courier");
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
    expect(body().getAllByRole("dialog")).toHaveLength(1);

    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(2));
    expect((mocks.mark.mock.calls[1]?.[1] as FormData).get("fulfillmentOrderId")).toBe("ful-1");
  });

  it("the list read FAILING on the re-read keeps the live owner, its draft and its refusal beside the unavailable note", async () => {
    const { finish } = deferredAction();
    const view = render(<Page {...props()} />);
    await openOn(cardOf("Fulfillment 1"));
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    await finish(refusal(copy.errorNotAvailable), () =>
      view.rerender(<Page {...props({ list: { kind: "unavailable" } })} />),
    );

    const dialog = await body().findByRole("dialog", { name: copy.markShippedTitle });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(copy.errorNotAvailable);
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
    expect(screen.getByText(en.orderPage.fulfilmentsUnavailable)).toBeInTheDocument();
    // the OTHER card, with nothing live, is not kept on a failed read (never shown as if the data were fresh)
    expect(screen.queryByRole("heading", { name: "Fulfillment 2" })).toBeNull();
  });

  it("a fulfilment that vanishes from the refreshed list stays mounted while its dialog is live", async () => {
    const { finish } = deferredAction();
    const view = render(<Page {...props()} />);
    await openOn(cardOf("Fulfillment 2"));
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    await finish(refusal(copy.errorNotAvailable), () =>
      view.rerender(<Page {...props({ list: { kind: "ok", fulfillments: [F1] } })} />),
    );

    expect(await body().findByRole("dialog", { name: copy.markShippedTitle })).toBeInTheDocument();
    expect(field(copy.trackingNumber).value).toBe("TRK 9");
  });

  it("success + dispatched: the dialog closes, it is announced and focus lands on the page heading", async () => {
    const { finish } = deferredAction();
    const view = render(<Page {...props()} />);
    await openOn(cardOf("Fulfillment 1"));
    fireEvent.click(submitButton());
    await waitFor(() => expect(mocks.mark).toHaveBeenCalledTimes(1));

    const dispatched = fulfillmentDto({
      ...F1,
      status: "shipment_dispatched",
      quantityClass: "shipped",
    });
    await finish({ status: "success" }, () =>
      view.rerender(<Page {...props({ list: { kind: "ok", fulfillments: [dispatched, F2] } })} />),
    );

    await waitFor(() => expect(body().queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("status")).toHaveTextContent(copy.markedShipped);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
    expect(mocks.mark).toHaveBeenCalledTimes(1);
  });

  async function pendingDismissed(how: "cancel" | "escape") {
    const deferred = deferredAction();
    const view = render(<Page {...props()} />);
    await openOn(cardOf("Fulfillment 1"));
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
    "pending, dismissed with %s, then an eligibility-changing refusal: it stays visible and focus moves to Dismiss, not the body",
    async (how) => {
      const { finish, view, busy } = await pendingDismissed(how);
      const dispatched = fulfillmentDto({ ...F1, status: "shipment_dispatched" });

      await finish(refusal(copy.errorAlreadyShipped), () =>
        view.rerender(
          <Page {...props({ list: { kind: "ok", fulfillments: [dispatched, F2] } })} />,
        ),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorAlreadyShipped);
      const dismiss = screen.getByRole("button", { name: copy.dismissRefusal });
      expect(busy.isConnected).toBe(false);
      await waitFor(() => expect(document.activeElement).toBe(dismiss));
      expect(mocks.mark).toHaveBeenCalledTimes(1);

      fireEvent.click(dismiss);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(document.activeElement).toBe(heading());
    },
  );

  it.each(["cancel", "escape"] as const)(
    "pending, dismissed with %s, focus moved to an unrelated control: it stays there",
    async (how) => {
      const { finish, view } = await pendingDismissed(how);
      const other = screen.getByRole("button", { name: "Elsewhere" });
      other.focus();
      const dispatched = fulfillmentDto({ ...F1, status: "shipment_dispatched" });

      await finish(refusal(copy.errorAlreadyShipped), () =>
        view.rerender(
          <Page {...props({ list: { kind: "ok", fulfillments: [dispatched, F2] } })} />,
        ),
      );

      expect(await screen.findByRole("alert")).toHaveTextContent(copy.errorAlreadyShipped);
      expect(document.activeElement).toBe(other);
    },
  );

  it("an owner that is idle and ineligible renders nothing (the dialog is not re-decided on the client)", () => {
    const view = render(
      <Page
        {...props({
          list: {
            kind: "ok",
            fulfillments: [fulfillmentDto({ id: "ful-1", status: "in_transit" })],
          },
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: copy.markShipped })).toBeNull();
    view.rerender(<Page {...props({ list: { kind: "ok", fulfillments: [F1] } })} />);
    expect(screen.getByRole("button", { name: copy.markShipped })).toBeInTheDocument();
  });
});
