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
    expect(mocks.load).toHaveBeenCalledWith({ productId: "p1", variantId: "v1" });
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
