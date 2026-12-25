import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { OrderFulfilmentFactsDto } from "@/lib/api/orders";
import {
  factLine,
  LINE_A,
  LINE_B,
  newApiOrder,
  oldApiOrder,
  partialFacts,
  untouchedFacts,
} from "@/lib/fulfillment/test-fixtures";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { OrderItemsCard } from "./order-items-card";

// Wave 3b-1b-2: the items card in its three modes (decided only from what the server sent). Real child
// components (button, form); only the server action is a stub.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({ createFulfillmentAction: vi.fn() }));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));

const unfulfilledSection = () =>
  screen.getByRole("region", { name: en.orderFulfillmentStatus.unfulfilled });
const show = (
  order: ReturnType<typeof newApiOrder>,
  t: Dictionary = en,
  locale: "en" | "ar" = "en",
) => render(<OrderItemsCard order={order} t={t} locale={locale} canFulfill />);

beforeEach(() => {
  expect.hasAssertions();
});

describe("unsupported (an older API): exactly today's card", () => {
  it("full lines with price × quantity and totals, the old badge count, the all-items button and the old link", () => {
    render(<OrderItemsCard order={oldApiOrder()} t={en} locale="en" canFulfill />);

    expect(screen.getByText("Unfulfilled (7)")).toBeInTheDocument();
    expect(screen.getAllByText(/× 5/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: en.orderPage.fulfillItems })).toBeInTheDocument();
    // no stepper form, no "Ordered items" fold, no new status
    expect(
      screen.queryByRole("button", { name: en.fulfilItemsForm.open, expanded: false }),
    ).toBeNull();
    expect(screen.queryByText(en.orderPage.orderedItems)).toBeNull();
  });

  it("says plainly that partial fulfilment isn't available on this server yet", () => {
    render(<OrderItemsCard order={oldApiOrder()} t={en} locale="en" canFulfill />);
    expect(screen.getByRole("note")).toHaveTextContent(en.orderPage.partialUnavailable);
  });

  it("the whole-order button submits every line at its full ordered quantity (no quantity choice)", () => {
    const { container } = render(
      <OrderItemsCard order={oldApiOrder()} t={en} locale="en" canFulfill />,
    );
    const form = container.querySelector("form") as HTMLFormElement;
    const data = new FormData(form);
    expect(data.getAll("includeItem")).toEqual(["a", "b"]);
    expect(data.get("quantity_a")).toBe("5");
    expect(data.get("quantity_b")).toBe("2");
    expect(container.querySelector('input[type="number"]')).toBeNull();
  });

  it("a stale 'partially_fulfilled' token from the API with no facts is still unsupported (never derived)", () => {
    const order = oldApiOrder({ fulfillmentStatus: "partially_fulfilled" });
    render(<OrderItemsCard order={order} t={en} locale="en" canFulfill />);
    expect(screen.queryByText(en.orderPage.orderedItems)).toBeNull();
    expect(screen.getByRole("link", { name: en.orderPage.viewFulfillment })).toHaveAttribute(
      "href",
      "/orders/order-1/fulfillment",
    );
  });
});

describe("the server's facts: remaining numbers, never derived", () => {
  it("lists ONLY the remaining quantity per line (3 + 2), never 'price × remaining', under 'Unfulfilled (5)'", () => {
    show(newApiOrder({ partial: true, facts: partialFacts() }));

    const section = unfulfilledSection();
    expect(within(section).getByRole("heading", { name: "Unfulfilled (5)" })).toBeInTheDocument();
    expect(within(section).getByText("Product a")).toBeInTheDocument();
    expect(
      within(section).getByText(en.orderPage.remainingUnits.replace("{count}", "3")),
    ).toBeInTheDocument();
    expect(
      within(section).getByText(en.orderPage.remainingUnits.replace("{count}", "2")),
    ).toBeInTheDocument();
    // no money, no ×, anywhere in the unfulfilled rows
    expect(section.textContent).not.toMatch(/EGP|\$|×/);
  });

  it("prints the SERVER's remaining even when it disagrees with ordered − shipped (the browser never recomputes)", () => {
    const facts = untouchedFacts({
      totals: {
        orderedUnits: 7,
        allocatedUnits: 0,
        allocatedUnshippedUnits: 0,
        shippedUnits: 0,
        deliveredUnits: 0,
        remainingToAllocate: 4,
        knownRemainingToAllocate: 4,
      },
      lines: [
        factLine(LINE_A, { remainingToAllocate: 4 }), // ordered 5, shipped 0, server says 4
        factLine(LINE_B, { remainingToAllocate: 0, allocatedUnits: 2 }),
      ],
    });
    show(newApiOrder({ partial: true, facts }));
    const section = unfulfilledSection();
    expect(
      within(section).getByText(en.orderPage.remainingUnits.replace("{count}", "4")),
    ).toBeInTheDocument();
    expect(within(section).queryByText("Product b")).toBeNull();
    expect(within(section).getByRole("heading", { name: "Unfulfilled (4)" })).toBeInTheDocument();
  });

  it("the heading badge carries the aggregate status and the server's remaining as its count", () => {
    show(newApiOrder({ partial: true, facts: partialFacts() }));
    expect(screen.getByText("Partially fulfilled (5)")).toBeInTheDocument();
  });

  it("states the units that are in fulfilments but not shipped yet, from the server's total", () => {
    const facts = partialFacts({
      totals: { ...partialFacts().totals, allocatedUnshippedUnits: 4 },
    });
    show(newApiOrder({ partial: true, facts }));
    expect(
      screen.getByText(en.orderPage.existingWorkNote.replace("{count}", "4")),
    ).toBeInTheDocument();
  });

  it("full-line money lives only in the collapsed 'Ordered items' section", () => {
    const { container } = show(newApiOrder({ partial: true, facts: partialFacts() }));
    const details = container.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(details).getByText(en.orderPage.orderedItems)).toBeInTheDocument();
    expect(details.textContent).toMatch(/× 5/);
    // and nowhere else
    const outside = container.cloneNode(true) as HTMLElement;
    outside.querySelector("details")?.remove();
    expect(outside.textContent).not.toMatch(/EGP/);
  });

  it("an unknown line shows its product with 'needs review' and NO number; the badge has no count; warnings are localized", () => {
    const facts = untouchedFacts({
      exact: false,
      status: "partially_fulfilled",
      totals: {
        orderedUnits: 7,
        allocatedUnits: null,
        allocatedUnshippedUnits: null,
        shippedUnits: null,
        deliveredUnits: null,
        remainingToAllocate: null,
        knownRemainingToAllocate: 2,
      },
      lines: [
        factLine(LINE_A, {
          state: "unknown",
          remainingToAllocate: null,
          allocatedUnits: null,
          shippedUnits: null,
        }),
        factLine(LINE_B),
      ],
      warnings: [
        { code: "LEGACY_ITEM_AMBIGUOUS" },
        { code: "SOMETHING_NEW" },
        { code: "constructor" },
      ],
      canCreate: { allowed: true, reason: null },
    });
    show(newApiOrder({ partial: true, facts }));

    const section = unfulfilledSection();
    expect(
      within(section).getByRole("heading", { name: en.orderFulfillmentStatus.unfulfilled }),
    ).toBeInTheDocument();
    const row = within(section).getByText("Product a").closest("li") as HTMLElement;
    expect(within(row).getByText(en.orderPage.needsReview)).toBeInTheDocument();
    expect(row.textContent).not.toMatch(/\d/);
    expect(screen.getByText("Partially fulfilled")).toBeInTheDocument();
    expect(screen.getByText(en.fulfillmentCard.warnings.LEGACY_ITEM_AMBIGUOUS)).toBeInTheDocument();
    // an unknown code — even a prototype key — gets the generic sentence, never a crash or a raw token
    expect(screen.getAllByText(en.fulfillmentCard.warnings.generic)).toHaveLength(2);
    expect(screen.getByText(en.orderPage.needsReviewNote)).toBeInTheDocument();
  });

  it("everything allocated: no rows, no button, the 'already in a fulfillment' note", () => {
    const facts = partialFacts({
      lines: [
        factLine(LINE_A, { remainingToAllocate: 0, allocatedUnits: 5 }),
        factLine(LINE_B, { remainingToAllocate: 0, allocatedUnits: 2 }),
      ],
      totals: { ...partialFacts().totals, remainingToAllocate: 0, knownRemainingToAllocate: 0 },
      canCreate: { allowed: false, reason: "NOTHING_REMAINING" },
    });
    show(newApiOrder({ partial: true, facts }));
    expect(
      screen.queryByRole("region", { name: en.orderFulfillmentStatus.unfulfilled }),
    ).toBeNull();
    expect(screen.getByText(en.orderPage.allFulfilledNote)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.fulfilItemsForm.open })).toBeNull();
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
  });

  it("a fully refunded or cancelled order offers no fulfil action in either new mode", () => {
    for (const partial of [true, false]) {
      for (const over of [{ paymentStatus: "refunded" as const }, { status: "cancelled" }]) {
        const view = show(newApiOrder({ partial, facts: partialFacts(), ...over }));
        expect(screen.queryByRole("button", { name: en.fulfilItemsForm.open })).toBeNull();
        expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
        view.unmount();
      }
    }
  });
});

describe("whole-order-only (new API, flag off)", () => {
  it("offers a plain button that submits the server's whole remaining — no steppers", () => {
    const { container } = show(newApiOrder({ partial: false, facts: partialFacts() }));

    expect(screen.getByRole("button", { name: en.orderPage.fulfillItems })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: en.fulfilItemsForm.open, expanded: false }),
    ).toBeNull();
    const data = new FormData(container.querySelector("form") as HTMLFormElement);
    expect(data.getAll("includeItem")).toEqual(["a", "b"]);
    // remaining 3 and 2 — not the ordered 5 and 2
    expect(data.get("quantity_a")).toBe("3");
    expect(data.get("quantity_b")).toBe("2");
  });

  it("is visible only while the server allows a create; PARTIAL_FULFILLMENT_DISABLED shows its explanation instead", () => {
    const facts: OrderFulfilmentFactsDto = partialFacts({
      canCreate: { allowed: false, reason: "PARTIAL_FULFILLMENT_DISABLED" },
    });
    show(newApiOrder({ partial: false, facts }));
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
    expect(screen.getByText(en.orderPage.partialDisabledNote)).toBeInTheDocument();
  });

  it("a legacy ambiguity that blocks creation says so", () => {
    const facts = partialFacts({
      canCreate: { allowed: false, reason: "LEGACY_FULFILMENT_AMBIGUOUS" },
    });
    show(newApiOrder({ partial: true, facts }));
    expect(screen.getByText(en.orderPage.legacyBlockedNote)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.fulfilItemsForm.open })).toBeNull();
  });
});

describe("partial (flag on): the quantity form", () => {
  it("opens the form with a stepper per remaining line, defaulting to the server's remaining", () => {
    show(newApiOrder({ partial: true, facts: partialFacts() }));
    fireEvent.click(screen.getByRole("button", { name: en.fulfilItemsForm.open, expanded: false }));
    expect(
      (
        screen.getByLabelText(
          en.fulfilItemsForm.quantityLabel.replace("{name}", "Product a"),
        ) as HTMLInputElement
      ).value,
    ).toBe("3");
    expect(
      (
        screen.getByLabelText(
          en.fulfilItemsForm.quantityLabel.replace("{name}", "Product b"),
        ) as HTMLInputElement
      ).value,
    ).toBe("2");
    expect(screen.queryByRole("button", { name: en.orderPage.fulfillItems })).toBeNull();
  });

  it("does not offer a stepper for a line the server cannot count", () => {
    const facts = partialFacts({
      lines: [factLine(LINE_A, { state: "unknown", remainingToAllocate: null }), factLine(LINE_B)],
    });
    show(newApiOrder({ partial: true, facts }));
    fireEvent.click(screen.getByRole("button", { name: en.fulfilItemsForm.open }));
    expect(
      screen.queryByLabelText(en.fulfilItemsForm.quantityLabel.replace("{name}", "Product a")),
    ).toBeNull();
    expect(
      screen.getByLabelText(en.fulfilItemsForm.quantityLabel.replace("{name}", "Product b")),
    ).toBeInTheDocument();
  });
});

describe("Arabic", () => {
  it("renders the new status, the section and the notes in Arabic", () => {
    show(newApiOrder({ partial: true, facts: partialFacts() }), ar as Dictionary, "ar");
    expect(
      screen.getByText(`${ar.orderFulfillmentStatus.partially_fulfilled} (5)`),
    ).toBeInTheDocument();
    expect(ar.orderFulfillmentStatus.partially_fulfilled).not.toBe(
      en.orderFulfillmentStatus.partially_fulfilled,
    );
    expect(screen.getByText(ar.orderPage.orderedItems)).toBeInTheDocument();
  });
});

describe("refunded units (wave 3b-2b)", () => {
  const withRefund = (over: Partial<typeof LINE_A>, facts = untouchedFacts()) =>
    newApiOrder({ partial: true, facts, items: [{ ...LINE_A, ...over }, LINE_B] });
  const fold = () => screen.getByText(en.orderPage.orderedItems).closest("details");

  it.each([
    ["en", en, "2 refunded", "1 waiting on an unconfirmed refund"],
    ["ar", ar, "اترد 2", "1 مستني استرداد لسه مش متأكد"],
  ] as const)(
    "are said beside what was ordered, and the list is open: %s",
    (locale, t, done, held) => {
      show(withRefund({ refundedQuantity: 2, refundPendingQuantity: 1 }), t, locale);
      const row = within(screen.getByText(done).closest("li") as HTMLElement);
      expect(row.getByText(/× 5/)).toBeInTheDocument();
      expect(row.getByText(held)).toBeInTheDocument();
      expect(screen.getAllByText(done)).toHaveLength(1);
      expect(screen.getByText(t.orderPage.orderedItems).closest("details")).toHaveAttribute("open");
    },
  );

  it("none, or an older API: nothing is said and the list stays folded", () => {
    show(withRefund({ refundedQuantity: 0, refundPendingQuantity: 0 }));
    expect(screen.queryByText(/refunded$|unconfirmed refund/)).toBeNull();
    expect(fold()).not.toHaveAttribute("open");
  });

  it("every unit gone before it shipped: nothing is left, instead of 'in a fulfillment'", () => {
    const { totals } = untouchedFacts();
    const facts = untouchedFacts({
      lines: [],
      totals: { ...totals, orderedUnits: 0, remainingToAllocate: 0, knownRemainingToAllocate: 0 },
      canCreate: { allowed: false, reason: "NOTHING_REMAINING" },
    });
    show(withRefund({ refundedQuantity: 5 }, facts));
    expect(screen.getByText(en.orderPage.nothingLeftToFulfill)).toBeInTheDocument();
    expect(screen.queryByText(en.orderPage.allFulfilledNote)).toBeNull();
  });
});
