import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import type { TimelineEntryDto } from "@/lib/api/orders";
import { formatCurrency } from "@/lib/format";
import type { OrderEditRecordDto } from "@/lib/orders/order-edit";
import { isolateName } from "@/lib/orders/order-timeline";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { OrderTimeline } from "./order-timeline";

vi.mock("@/app/orders/annotation-actions", () => ({
  postOrderCommentAction: vi.fn(),
  editOrderCommentAction: vi.fn(),
  deleteOrderCommentAction: vi.fn(),
}));

const EVENT_TYPES = [
  "placed",
  "paid",
  "refunded",
  "created",
  "confirmed",
  "cancelled",
  "held",
  "resumed",
  "awaiting_payment",
  "payment_requested",
  "payment_received",
  "payment_failed",
  "ready_for_fulfillment",
  "fulfillment_requested",
  "fulfilled",
  "partially_fulfilled",
  "delivered",
  "return_requested",
  "returned",
  "refund_requested",
  "closed",
] as const;

const entry = (type: string, minute = 0) => ({
  type,
  occurredAt: new Date(2026, 9, 9, 20, minute).toISOString(),
});

function renderTimeline(
  history: { type: string; occurredAt: string }[],
  paymentProvider: string | null = "cod",
  locale: "en" | "ar" = "en",
) {
  render(
    <OrderTimeline
      history={history}
      totalMinor={1999}
      currency="USD"
      paymentProvider={paymentProvider}
      t={locale === "en" ? en : ar}
      locale={locale}
    />,
  );
}

const firstLine = (li: HTMLElement) => li.querySelector("p")?.textContent;

describe("OrderTimeline — in words (Plan 3B)", () => {
  it("says Order placed for the first event", () => {
    renderTimeline([entry("created")]);

    expect(screen.getByText("Order placed")).toBeInTheDocument();
  });

  it("says what is pending, how much, and how the customer pays", () => {
    renderTimeline([entry("created"), entry("payment_requested", 1)]);

    expect(screen.getByText("Payment of $19.99 pending (Cash on delivery)")).toBeInTheDocument();
  });

  it("drops the parenthesis when the method is not known", () => {
    renderTimeline([entry("payment_requested")], null);

    expect(screen.getByText("Payment of $19.99 pending")).toBeInTheDocument();
  });

  it("says when a payment was received", () => {
    renderTimeline([entry("payment_received")]);

    expect(screen.getByText("Payment of $19.99 received")).toBeInTheDocument();
  });

  it("lists the newest event first", () => {
    renderTimeline([entry("created", 0), entry("confirmed", 1), entry("cancelled", 2)]);

    expect(screen.getAllByRole("listitem").map(firstLine)).toEqual([
      "Order cancelled",
      "Order confirmed",
      "Order placed",
    ]);
  });

  it("has words for every lifecycle event, in both languages — never a raw code", () => {
    for (const locale of ["en", "ar"] as const) {
      for (const type of EVENT_TYPES) {
        document.body.innerHTML = "";
        renderTimeline([entry(type)], "cod", locale);
        const text = firstLine(screen.getByRole("listitem")) ?? "";
        expect(text, `${locale}: ${type}`).not.toBe(type);
        expect(text, `${locale}: ${type}`).not.toMatch(/[{}]/);
        expect(text.length, `${locale}: ${type}`).toBeGreaterThan(3);
      }
    }
  });

  it("shows an event this build has no words for as its raw name", () => {
    renderTimeline([entry("some_future_event")]);

    expect(screen.getByText("some_future_event")).toBeInTheDocument();
  });

  it("is in Arabic on an Arabic page", () => {
    renderTimeline([entry("created")], "cod", "ar");

    expect(screen.getByText("تم إنشاء الطلب")).toBeInTheDocument();
  });
});

describe("OrderTimeline — staff comments and activity (order operations Part 2)", () => {
  const staffLine = (overrides: Partial<TimelineEntryDto>): TimelineEntryDto => ({
    id: "e-1",
    kind: "comment",
    authorName: "Ahmed",
    body: "Called",
    data: {},
    createdAt: "2026-10-19T08:00:00.000Z",
    editedAt: null,
    deleted: false,
    canEdit: false,
    canDelete: false,
    ...overrides,
  });

  function renderMerged(entries: TimelineEntryDto[], canComment = false) {
    render(
      <OrderTimeline
        history={[
          { type: "created", occurredAt: "2026-10-18T20:00:00.000Z" },
          { type: "confirmed", occurredAt: "2026-10-18T22:30:00.000Z" },
        ]}
        totalMinor={1999}
        currency="USD"
        paymentProvider="cod"
        t={en}
        locale="en"
        entries={entries}
        timeZone="Africa/Cairo"
        orderId="o-1"
        canComment={canComment}
      />,
    );
  }

  it("merges events and staff lines newest first, one section per shop day", () => {
    renderMerged([
      staffLine({
        id: "e-2",
        kind: "tags_added",
        body: null,
        data: { tags: ["VIP", "urgent"] },
        createdAt: "2026-10-19T09:00:00.000Z",
      }),
      staffLine({}),
    ]);
    expect(screen.getAllByRole("region")).toHaveLength(2);
    expect(screen.getAllByRole("listitem").map(firstLine)).toEqual([
      `${isolateName("Ahmed")} added tags ${isolateName("VIP")}, ${isolateName("urgent")}`,
      "Called",
      "Order confirmed",
      "Order placed",
    ]);
  });

  it('shows a deleted comment as "Comment deleted" with no buttons', () => {
    renderMerged([staffLine({ deleted: true, body: null, canEdit: false, canDelete: false })]);
    expect(screen.getByText("Comment deleted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("names who wrote a deleted comment, and when, with the name isolated from the line", () => {
    renderMerged([staffLine({ deleted: true, body: null, authorName: "أحمد" })]);
    const item = screen.getByText("Comment deleted").closest("li") as HTMLElement;
    expect(item.textContent).toContain("⁨أحمد⁩");
    expect(item.textContent).toMatch(/⁩ · .*\d/);
  });

  it("links 'Order created from draft #D3' to its draft, the number isolated (Ruling 24)", () => {
    renderMerged([
      staffLine({
        id: "e-3",
        kind: "created_from_draft",
        authorName: null,
        body: null,
        data: { draftNumber: "D3", draftId: "d-1" },
      }),
      staffLine({ id: "e-4", kind: "archived", body: null, data: {} }),
    ]);
    const link = screen.getByRole("link", { name: /Order created from draft/ });
    expect(link).toHaveAttribute("href", "/draft-orders/d-1");
    expect(link.textContent).toBe(`Order created from draft ${isolateName("#D3")}`);
    expect(screen.getAllByRole("link")).toHaveLength(1);
  });

  it("shows a staff entry of an unknown kind as generic staff activity, never blank", () => {
    renderMerged([
      staffLine({ kind: "future_kind" as TimelineEntryDto["kind"], body: null, data: {} }),
    ]);
    expect(screen.getByText("Staff activity")).toBeInTheDocument();
  });

  it("offers the composer only to staff who may comment", () => {
    renderMerged([], false);
    expect(screen.queryByPlaceholderText("Leave a comment...")).toBeNull();
    document.body.innerHTML = "";
    renderMerged([], true);
    expect(screen.getByPlaceholderText("Leave a comment...")).toBeInTheDocument();
  });
});

describe("OrderTimeline — refunds (wave 3b-2b)", () => {
  const refund = {
    id: "r-1",
    amountMinor: 1050,
    currency: "USD",
    source: "order_route" as const,
    refundedAt: "2026-10-19T08:00:00.000Z",
    detail: {
      staffName: "Ahmed",
      reason: "torn <b>box</b>",
      shippingMinor: 0,
      notifyCustomer: true,
      lines: [{ orderItemId: "a", from: "unfulfilled" as const, quantity: 2 }],
    },
  };

  it("says who refunded how much, what for and why, before the older events", () => {
    render(
      <OrderTimeline
        history={[entry("created")]}
        totalMinor={1999}
        currency="USD"
        paymentProvider="cod"
        t={en}
        locale="en"
        refunds={[refund]}
        items={[{ id: "a", name: "Toy", variantTitle: "Red" }]}
      />,
    );
    const [newest] = screen.getAllByRole("listitem");
    expect(newest).toHaveTextContent(`${isolateName("Ahmed")} refunded $10.50`);
    expect(newest).toHaveTextContent("Toy · Red × 2");
    expect(newest).toHaveTextContent("torn <b>box</b>");
  });
});

describe("OrderTimeline — edits (wave 3b-4a)", () => {
  const at = (minute: number) => new Date(2026, 9, 9, 20, minute).toISOString();
  const line = (name: string, from: number, to: number, variantTitle: string | null = null) => ({
    name,
    variantTitle,
    from,
    to,
  });
  const edit = (over: Partial<OrderEditRecordDto> = {}): OrderEditRecordDto => ({
    at: at(30),
    staffName: "Ahmed",
    reason: "phoned",
    added: [line("Cap", 0, 2)],
    removed: [line("Mug", 1, 0)],
    changed: [line("Tee", 2, 3, "Small")],
    shippingFrom: 0,
    shippingTo: 1000,
    beforeTotalMinor: 170_000,
    afterTotalMinor: 145_000,
    ...over,
  });
  const show = (edits?: readonly OrderEditRecordDto[] | null, locale: "en" | "ar" = "en") =>
    render(
      <OrderTimeline
        history={[entry("created")]}
        totalMinor={145_000}
        currency="EGP"
        paymentProvider="cod"
        t={locale === "en" ? en : ar}
        locale={locale}
        {...(edits === undefined ? {} : { edits })}
      />,
    );
  const money = (minor: number, locale: "en" | "ar" = "en") =>
    isolateName(formatCurrency(locale, minor, "EGP"));
  const words = (li: Element | null | undefined) =>
    [...(li?.querySelectorAll("p") ?? [])].slice(0, -1).map((p) => p.textContent);
  const lineOf = (title: string) => screen.getByText(title).closest("li");
  const titled = (name: string, t: Dictionary = en) =>
    t.orderEdit.timeline.title.replace("{name}", () => isolateName(name));

  it("says who, what was added, removed and changed, the fee, the totals and why", () => {
    expect.hasAssertions();
    show([edit()]);
    expect(words(lineOf(titled("Ahmed")))).toEqual([
      titled("Ahmed"),
      `Added ${isolateName("Cap")} × 2`,
      `Removed ${isolateName("Mug")} × 1`,
      `${isolateName("Tee (Small)")}: 2 → 3`,
      `Shipping fee: ${money(0)} → ${money(1000)}`,
      `Total: ${money(170_000)} → ${money(145_000)}`,
      "phoned",
    ]);
    expect(screen.queryByText(en.orderEdit.timeline.unavailable)).toBeNull();
  });

  it("without a name, a reason, a fee change or lines: only what there is", () => {
    expect.hasAssertions();
    show([
      edit({
        staffName: null,
        reason: null,
        added: [],
        removed: [],
        changed: [line("Tee", 3, 2)],
        shippingFrom: undefined,
        shippingTo: undefined,
      }),
    ]);
    const title = titled(en.orderEdit.timeline.staff);
    expect(words(lineOf(title))).toEqual([
      title,
      `${isolateName("Tee")}: 3 → 2`,
      `Total: ${money(170_000)} → ${money(145_000)}`,
    ]);
  });

  it("the SKU stands in where the server sends one and there is no variant title", () => {
    expect.hasAssertions();
    show([
      edit({
        added: [{ ...line("Train", 0, 1), sku: "TR-RED" }],
        removed: [],
        changed: [
          { ...line("Train", 3, 6), sku: "TR-BLUE" },
          { ...line("Tee", 1, 2, "Small"), sku: "TEE-S" },
        ],
      }),
    ]);
    const said = words(lineOf(titled("Ahmed")));
    expect(said).toContain(`Added ${isolateName("Train (TR-RED)")} × 1`);
    expect(said).toContain(`${isolateName("Train (TR-BLUE)")}: 3 → 6`);
    expect(said).toContain(`${isolateName("Tee (Small)")}: 1 → 2`);
  });

  it("staff-written names go in literally", () => {
    expect.hasAssertions();
    show([edit({ staffName: "$& {name}", added: [line("{count} $1", 0, 2)] })]);
    expect(words(lineOf(titled("$& {name}")))).toContain(`Added ${isolateName("{count} $1")} × 2`);
  });

  it("newest first, and above an event of the same instant", () => {
    expect.hasAssertions();
    show([edit({ staffName: "Second" }), edit({ staffName: "First", at: at(0) })]);
    const titles = screen.getAllByRole("listitem").map((li) => li.querySelector("p")?.textContent);
    expect(titles).toEqual([titled("Second"), titled("First"), "Order placed"]);
  });

  it("could not be read: says so, which is not the same as none", () => {
    expect.hasAssertions();
    show(null);
    expect(screen.getByRole("note")).toHaveTextContent(en.orderEdit.timeline.unavailable);
  });

  it.each([
    ["none", [] as readonly OrderEditRecordDto[]],
    ["an older API", undefined],
  ])("%s: nothing about edits", (_name, edits) => {
    expect.hasAssertions();
    show(edits);
    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });

  it("in Arabic", () => {
    expect.hasAssertions();
    show([edit()], "ar");
    const said = words(lineOf(titled("Ahmed", ar)));
    expect(said).toContain(`ضاف ${isolateName("Cap")} × 2`);
    expect(said).toContain(`الإجمالي: من ${money(170_000, "ar")} لـ ${money(145_000, "ar")}`);
  });
});

describe("OrderTimeline — the discount given by hand (wave 3b-4b)", () => {
  const terms = (
    valueType: "fixed" | "percentage",
    value: number,
    reason: string | null,
    amountMinor: number,
  ) => ({ valueType, value, reason, amountMinor });
  const tenth = terms("percentage", 10, "Loyal", 5_000);
  const flat = terms("fixed", 2_500, null, 2_500);
  const edit = (over: Partial<OrderEditRecordDto> = {}): OrderEditRecordDto => ({
    at: new Date(2026, 9, 9, 20, 30).toISOString(),
    staffName: "Ahmed",
    reason: null,
    added: [],
    removed: [],
    changed: [],
    beforeTotalMinor: 80_000,
    afterTotalMinor: 75_000,
    ...over,
  });
  /** What the edit's entry says between its title and its total. */
  const said = (over: Partial<OrderEditRecordDto>, locale: "en" | "ar" = "en") => {
    const t = locale === "en" ? en : ar;
    render(
      <OrderTimeline
        history={[]}
        totalMinor={75_000}
        currency="EGP"
        paymentProvider="cod"
        edits={[edit(over)]}
        t={t}
        locale={locale}
      />,
    );
    const entry = screen.getByRole("listitem");
    return [...entry.querySelectorAll("p")].slice(1, -2).map((p) => p.textContent);
  };
  const money = (minor: number, locale: "en" | "ar" = "en") =>
    isolateName(formatCurrency(locale, minor, "EGP"));
  const named = (name: string, value: string) => `${isolateName(name)} (${value})`;
  const percent = isolateName("10%");

  it("added: its name, value and what it took off", () => {
    expect.hasAssertions();
    expect(said({ customDiscountFrom: null, customDiscountTo: tenth })).toEqual([
      `Discount added: ${named("Loyal", percent)}, ${money(5_000)}`,
    ]);
  });

  it("removed: its name, the default one without a reason", () => {
    expect.hasAssertions();
    expect(said({ customDiscountFrom: flat, customDiscountTo: null })).toEqual([
      `Discount removed: ${isolateName("Custom discount")}`,
    ]);
  });

  it("changed: from one to the other", () => {
    expect.hasAssertions();
    expect(said({ customDiscountFrom: flat, customDiscountTo: tenth })).toEqual([
      `Discount: ${named("Custom discount", money(2_500))} → ${named("Loyal", percent)}`,
    ]);
  });

  it.each([
    ["an older record, or one that kept the discount", {}],
    ["none before and none after", { customDiscountFrom: null, customDiscountTo: null }],
  ])("%s: nothing about a discount", (_name, over) => {
    expect.hasAssertions();
    expect(said(over)).toEqual([]);
  });

  it("in Arabic", () => {
    expect.hasAssertions();
    expect(said({ customDiscountFrom: null, customDiscountTo: flat }, "ar")).toEqual([
      `ضاف خصم: ${named("خصم مخصص", money(2_500, "ar"))}، ${money(2_500, "ar")}`,
    ]);
  });
});
