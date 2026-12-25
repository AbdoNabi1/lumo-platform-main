import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { InventoryAdjustmentDto } from "@/lib/api/inventory";
import { STOCK_ADJUSTMENT_REASONS } from "@/lib/inventory/stock-adjustment-reasons";
import { createStockDraftStore } from "@/lib/inventory/stock-draft-store";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { AdjustmentHistoryDrawer } from "./adjustment-history-drawer";
import { StockDraftProvider, useStockDrafts } from "./stock-draft-context";

const mocks = vi.hoisted(() => ({ load: vi.fn() }));
vi.mock("@/app/inventory/actions", () => ({
  saveStockBatchAction: vi.fn(),
  loadAdjustmentsAction: mocks.load,
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(""),
}));

const rows = [
  { productId: "p1", variantId: "v1", productTitle: "Linen Tee", variantTitle: "Blue / M" },
];
const locations = new Map([["w1", "Main shop"]]);

function entry(n: number, over: Partial<InventoryAdjustmentDto> = {}): InventoryAdjustmentDto {
  return {
    id: `h${n}`,
    createdAt: `2026-12-0${n}T10:00:00.000Z`,
    kind: "adjust",
    reason: "damaged",
    delta: -2,
    onHandAfter: 8,
    reservedAfter: 3,
    warehouseId: "w1",
    productId: "p1",
    variantId: "v1",
    note: null,
    actorLabel: "Amira",
    ...over,
  };
}

function Opener() {
  const { openDrawer } = useStockDrafts();
  return (
    <button type="button" onClick={() => openDrawer("p1", "v1")}>
      open history
    </button>
  );
}

function mount(dictionary: Dictionary = en, locale: "en" | "ar" = "en") {
  return render(
    <StockDraftProvider
      sessionKey="tenant-a:staff-1"
      copy={dictionary.stockAdjust}
      store={createStockDraftStore()}
    >
      <Opener />
      <AdjustmentHistoryDrawer rows={rows} locations={locations} locale={locale} t={dictionary} />
    </StockDraftProvider>,
  );
}

async function openDrawer() {
  fireEvent.click(screen.getByRole("button", { name: "open history" }));
  return screen.findByRole("dialog");
}

beforeEach(() => {
  expect.hasAssertions();
  mocks.load.mockReset();
});
afterEach(cleanup);

describe("AdjustmentHistoryDrawer", () => {
  it("newest first with localized reason labels (7 reasons × en/ar)", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      items: [
        entry(3, { reason: "count", delta: 4, kind: "receive" }),
        entry(2, { reason: "theft_or_loss" }),
        entry(1, { reason: "correction" }),
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(3));
    const items = within(dialog).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Received · Count");
    expect(items[0]).toHaveTextContent("+4");
    expect(items[1]).toHaveTextContent("Adjusted · Theft or loss");
    expect(items[1]).toHaveTextContent("-2");
    expect(items[2]).toHaveTextContent("Adjusted · Correction");
    expect(items[0]).toHaveTextContent("On hand after: 8");
    expect(items[0]).toHaveTextContent("Main shop");
    expect(mocks.load).toHaveBeenCalledWith({
      productId: "p1",
      variantId: "v1",
      includeOrderShipments: true,
      includeOrderReturns: true,
      includeOrderRefunds: true,
    });
    expect(within(dialog).getByText("Linen Tee").closest('bdi[dir="auto"]')).not.toBeNull();

    // every one of the seven reasons has a label in both languages
    for (const dictionary of [en, ar]) {
      for (const reason of STOCK_ADJUSTMENT_REASONS) {
        expect(dictionary.stockAdjust.reasons[reason].length).toBeGreaterThan(0);
      }
    }
  });

  it("renders in Arabic with the agreed reason terms", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      items: [entry(1, { reason: "return_restock", actorLabel: null })],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    mount(ar, "ar");
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(1));
    expect(dialog).toHaveTextContent("رجوع مرتجع للمخزون");
    expect(dialog).toHaveTextContent(ar.adjustmentHistory.staff);
    expect(dialog).toHaveTextContent(ar.adjustmentHistory.title);
  });

  it("actorLabel shown; null → localized Staff; no id/email text anywhere in document.body", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      items: [
        entry(2, { actorLabel: "Amira" }),
        entry(1, { actorLabel: null, note: "shelf count" }),
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(2));
    expect(within(dialog).getByText("Amira")).toBeInTheDocument();
    expect(within(dialog).getByText("Staff")).toBeInTheDocument();
    expect(within(dialog).getByText("shelf count")).toBeInTheDocument();
    const text = document.body.textContent ?? "";
    for (const forbidden of ["staff-1", "actorId", "@", "h1", "h2", "tenant-a", "item-"]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("load-more with cursor", async () => {
    mocks.load
      .mockResolvedValueOnce({
        outcome: "ok",
        items: [entry(3), entry(2)],
        pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
      })
      .mockResolvedValueOnce({
        outcome: "ok",
        items: [entry(1)],
        pageInfo: { hasNextPage: false, endCursor: null },
      });
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(2));
    fireEvent.click(within(dialog).getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(3));
    expect(mocks.load).toHaveBeenLastCalledWith({
      productId: "p1",
      variantId: "v1",
      includeOrderShipments: true,
      includeOrderReturns: true,
      includeOrderRefunds: true,
      after: "cursor-2",
    });
    expect(within(dialog).queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("error state", async () => {
    mocks.load.mockResolvedValue({ outcome: "error", message: "boom" });
    mount();
    const dialog = await openDrawer();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Couldn't load the history.",
    );
    expect(within(dialog).queryByRole("list")).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Load more" })).not.toBeInTheDocument();
  });

  it("says so when the staff member cannot read history, and when there is none", async () => {
    mocks.load.mockResolvedValue({ outcome: "unauthorized" });
    mount();
    let dialog = await openDrawer();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "You don't have permission to see the history.",
    );
    cleanup();

    mocks.load.mockResolvedValue({
      outcome: "ok",
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    mount();
    dialog = await openDrawer();
    expect(await within(dialog).findByText("No changes recorded yet.")).toBeInTheDocument();
  });

  it("a thrown read is the error state", async () => {
    mocks.load.mockRejectedValueOnce(new Error("network"));
    mount();
    const dialog = await openDrawer();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Couldn't load the history.",
    );
  });
});

describe("AdjustmentHistoryDrawer — shipped-order rows (wave 3b-1b, R9)", () => {
  const ORDER = "7b0c1f2e-5a3d-4c8e-9f10-2a6b8d4e1c33";
  const shipment = (n: number, over: Partial<InventoryAdjustmentDto> = {}) =>
    entry(n, {
      kind: "order_shipment",
      reason: "correction",
      delta: -3,
      actorLabel: null,
      orderRef: ORDER,
      fulfillmentOrderId: "ful-1",
      orderNumber: "1042",
      ...over,
    });
  const page = (items: InventoryAdjustmentDto[]) =>
    mocks.load.mockResolvedValue({
      outcome: "ok",
      items,
      pageInfo: { hasNextPage: false, endCursor: null },
    });

  it("shows 'Shipped — order #N' as a link to the order, with the actor System and no reason", async () => {
    page([shipment(2), entry(1)]);
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(2));

    const [row] = within(dialog).getAllByRole("listitem");
    const link = within(row as HTMLElement).getByRole("link", { name: /Shipped — order #\s*1042/ });
    expect(link).toHaveAttribute("href", `/orders/${ORDER}`);
    expect(within(row as HTMLElement).getByText("System")).toBeInTheDocument();
    expect(row).not.toHaveTextContent("Staff");
    // The stored `correction` reason is a compatibility value: never printed for this kind.
    expect(row).not.toHaveTextContent(en.stockAdjust.reasons.correction);
    expect(row).toHaveTextContent("-3");
    expect(row).toHaveTextContent("On hand after: 8");
    // The staff row beside it is unchanged.
    expect(within(dialog).getByText("Amira")).toBeInTheDocument();
    expect(dialog).toHaveTextContent(`Adjusted · ${en.stockAdjust.reasons.damaged}`);
  });

  it("is plain 'Shipped' (no link, no number) when the order number is missing", async () => {
    page([shipment(1, { orderNumber: undefined })]);
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(1));

    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(within(dialog).getByText("Shipped")).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("#");
  });

  it("never links an order reference that is not a UUID, and never prints ids", async () => {
    page([shipment(1, { orderRef: "../../admin", orderNumber: "7" })]);
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(1));

    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent("Shipped — order #7");
    const text = document.body.textContent ?? "";
    for (const forbidden of ["../../admin", "ful-1", ORDER]) expect(text).not.toContain(forbidden);
  });

  it("an old API (no system rows, none of the new fields) renders exactly as before", async () => {
    page([entry(2), entry(1, { actorLabel: null })]);
    mount();
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(2));

    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("System")).not.toBeInTheDocument();
    expect(within(dialog).getByText("Staff")).toBeInTheDocument();
  });

  it("renders in Arabic with the number isolated for right-to-left text", async () => {
    page([shipment(1)]);
    mount(ar, "ar");
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(1));

    const link = within(dialog).getByRole("link");
    expect(link).toHaveAttribute("href", `/orders/${ORDER}`);
    expect(link.querySelector("bdi")).toHaveTextContent("1042");
    expect(link).toHaveTextContent(ar.adjustmentHistory.orderShipment.replace("{number}", "1042"));
    expect(within(dialog).getByText(ar.adjustmentHistory.system)).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(ar.stockAdjust.reasons.correction);
  });

  it("has the new copy in both languages, and 'shipped' is not a reason a person can pick", () => {
    for (const dictionary of [en, ar]) {
      expect(dictionary.adjustmentHistory.kinds.order_shipment.length).toBeGreaterThan(0);
      expect(dictionary.adjustmentHistory.system.length).toBeGreaterThan(0);
      expect(dictionary.adjustmentHistory.orderShipment).toContain("{number}");
    }
    expect(STOCK_ADJUSTMENT_REASONS as readonly string[]).not.toContain("order_shipment");
  });
});

describe("AdjustmentHistoryDrawer — returned-stock rows (wave 3b-1b-3)", () => {
  const ORDER = "7b0c1f2e-5a3d-4c8e-9f10-2a6b8d4e1c33";
  const returned = (n: number, over: Partial<InventoryAdjustmentDto> = {}) =>
    entry(n, {
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      actorLabel: "Omar",
      orderRef: ORDER,
      returnRequestId: "ret-1",
      orderNumber: "1042",
      ...over,
    });
  const serve = (items: InventoryAdjustmentDto[]) =>
    mocks.load.mockResolvedValue({
      outcome: "ok",
      items,
      pageInfo: { hasNextPage: false, endCursor: null },
    });
  async function rowsOf(count: number, dictionary: Dictionary = en, locale: "en" | "ar" = "en") {
    mount(dictionary, locale);
    const dialog = await openDrawer();
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(count));
    return { dialog, items: within(dialog).getAllByRole("listitem") };
  }

  it("shows 'Returned — order #N' as a link, by the staff member, with no reason", async () => {
    serve([returned(1)]);
    const { items } = await rowsOf(1);
    const [row] = items as [HTMLElement];
    const link = within(row).getByRole("link", { name: /Returned — order #\s*1042/ });
    expect(link).toHaveAttribute("href", `/orders/${ORDER}`);
    expect(within(row).getByText("Omar")).toBeInTheDocument();
    expect(row).not.toHaveTextContent("System");
    expect(row).not.toHaveTextContent(en.stockAdjust.reasons.return_restock);
    expect(row).toHaveTextContent("+2");
    expect(document.body.textContent).not.toContain("ret-1");
    expect(document.body.textContent).not.toContain(ORDER);
  });

  it("falls back to plain 'Returned' and to 'Staff', and never links a non-UUID", async () => {
    serve([
      returned(2, { orderNumber: undefined, actorLabel: null }),
      returned(1, { orderRef: "../../admin", orderNumber: "7" }),
    ]);
    const { dialog, items } = await rowsOf(2);
    expect(within(dialog).queryByRole("link")).not.toBeInTheDocument();
    expect(within(items[0]!).getByText("Returned")).toBeInTheDocument();
    expect(within(items[0]!).getByText("Staff")).toBeInTheDocument();
    expect(items[0]).not.toHaveTextContent("#");
    expect(items[1]).toHaveTextContent("Returned — order #7");
    expect(document.body.textContent).not.toContain("../../admin");
  });

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)("shows stock a refund put back as its own kind: %s", async (locale, t) => {
    const over = {
      kind: "order_refund",
      returnRequestId: undefined,
      refundRequestId: "ref-1",
    } as const;
    serve([returned(2, over), returned(1, { ...over, orderNumber: undefined })]);
    const { items } = await rowsOf(2, t, locale);
    const link = within(items[0]!).getByRole("link");
    expect(link).toHaveAttribute("href", `/orders/${ORDER}`);
    expect(link).toHaveTextContent(t.adjustmentHistory.orderRefund.replace("{number}", "1042"));
    expect(within(items[0]!).getByText("Omar")).toBeInTheDocument();
    expect(items[0]).not.toHaveTextContent(t.stockAdjust.reasons.return_restock);
    expect(within(items[1]!).getByText(t.adjustmentHistory.kinds.order_refund)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("ref-1");
  });

  it("says it in Arabic with the number isolated", async () => {
    serve([returned(1, { actorLabel: null })]);
    const { dialog, items } = await rowsOf(1, ar, "ar");
    const link = within(dialog).getByRole("link");
    expect(link.querySelector("bdi")).toHaveTextContent("1042");
    expect(link).toHaveTextContent(ar.adjustmentHistory.orderReturn.replace("{number}", "1042"));
    expect(within(items[0]!).getByText(ar.adjustmentHistory.staff)).toBeInTheDocument();
    const said = [ar.adjustmentHistory.orderReturn, ar.adjustmentHistory.kinds.order_return];
    expect(said.join(" ").replace("{number}", "")).not.toMatch(/[A-Za-z]/);
  });

  it("keeps both kinds of system row across cursor pages", async () => {
    const shipped = entry(5, {
      kind: "order_shipment",
      reason: "correction",
      actorLabel: null,
      orderNumber: "1001",
    });
    mocks.load
      .mockResolvedValueOnce({
        outcome: "ok",
        items: [shipped, returned(4), entry(3)],
        pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
      })
      .mockResolvedValueOnce({
        outcome: "ok",
        items: [returned(2, { orderNumber: "1043" }), entry(1)],
        pageInfo: { hasNextPage: false, endCursor: null },
      });
    const { dialog } = await rowsOf(3);
    fireEvent.click(within(dialog).getByRole("button", { name: en.adjustmentHistory.loadMore }));
    await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(5));
    const items = within(dialog).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Shipped — order #1001");
    expect(items[0]).toHaveTextContent("System");
    expect(items[1]).toHaveTextContent("Returned — order #1042");
    expect(items[3]).toHaveTextContent("Returned — order #1043");
    expect(mocks.load.mock.calls[1]![0]).toEqual({
      productId: "p1",
      variantId: "v1",
      includeOrderShipments: true,
      includeOrderReturns: true,
      includeOrderRefunds: true,
      after: "cursor-1",
    });
  });

  it("says in the description that returns are listed too", () => {
    expect(en.adjustmentHistory.description).toMatch(/returns/i);
    expect(ar.adjustmentHistory.description).toContain("المرتجعات");
  });
});

describe("AdjustmentHistoryDrawer — a label that is no name (T4b-2 fix, F5)", () => {
  it.each(["amira@example.test", "   "])(
    "says Staff for %j and prints none of it",
    async (label) => {
      mocks.load.mockResolvedValue({
        outcome: "ok",
        items: [entry(2, { actorLabel: label }), entry(1, { actorLabel: " Omar " })],
        pageInfo: { hasNextPage: false, endCursor: null },
      });
      mount();
      const dialog = await openDrawer();
      await waitFor(() => expect(within(dialog).getAllByRole("listitem")).toHaveLength(2));
      const [first, second] = within(dialog).getAllByRole("listitem");
      expect(within(first!).getByText("Staff")).toBeInTheDocument();
      expect(within(second!).getByText("Omar")).toBeInTheDocument();
      expect(document.body.textContent).not.toContain("@");
    },
  );
});
