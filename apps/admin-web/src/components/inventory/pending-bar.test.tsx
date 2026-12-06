import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createStockDraftStore } from "@/lib/inventory/stock-draft-store";
import type { StockDraftInput } from "@/lib/inventory/stock-draft-reducer";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { PendingBar } from "./pending-bar";
import { StockDraftProvider, useStockDrafts } from "./stock-draft-context";

const mocks = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("@/app/inventory/actions", () => ({
  saveStockBatchAction: mocks.save,
  loadAdjustmentsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(""),
}));

const draft = (n: number): StockDraftInput => ({
  productId: "p1",
  variantId: `v${n}`,
  warehouseId: "w1",
  mode: "available",
  value: n,
  reason: "correction",
  note: "",
  label: `Tee ${n} · Main shop`,
});

function Adder({ count }: { count: number }) {
  const drafts = useStockDrafts();
  return (
    <button
      type="button"
      onClick={() => {
        for (let n = 1; n <= count; n += 1) drafts.upsert(draft(n));
      }}
    >
      add
    </button>
  );
}

function mount(count = 2, locale: "en" | "ar" = "en") {
  const dictionary = locale === "en" ? en : ar;
  return render(
    <StockDraftProvider
      sessionKey="tenant-a:staff-1"
      copy={dictionary.stockAdjust}
      store={createStockDraftStore()}
    >
      <Adder count={count} />
      <PendingBar locale={locale} />
    </StockDraftProvider>,
  );
}

beforeEach(() => {
  expect.hasAssertions();
  mocks.save.mockReset();
});
afterEach(cleanup);

describe("PendingBar", () => {
  it("N unsaved changes with Discard and Save", () => {
    mount(2);
    fireEvent.click(screen.getByRole("button", { name: "add" }));
    expect(screen.getByRole("status")).toHaveTextContent("2 unsaved changes");
    expect(screen.getByRole("button", { name: "Discard" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("uses the singular for one change and Arabic's own plural categories", () => {
    mount(1);
    fireEvent.click(screen.getByRole("button", { name: "add" }));
    expect(screen.getByRole("status")).toHaveTextContent("1 unsaved change");
    cleanup();

    for (const [count, expected] of [
      [1, ar.stockAdjust.bar.unsaved.one],
      [2, ar.stockAdjust.bar.unsaved.two],
      [3, ar.stockAdjust.bar.unsaved.few.replace("{count}", new Intl.NumberFormat("ar").format(3))],
      [
        11,
        ar.stockAdjust.bar.unsaved.many.replace("{count}", new Intl.NumberFormat("ar").format(11)),
      ],
    ] as const) {
      mount(count, "ar");
      fireEvent.click(screen.getByRole("button", { name: "add" }));
      expect(screen.getByRole("status")).toHaveTextContent(expected);
      cleanup();
    }
  });

  it("Saved status role=status after success; cleared on next edit", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: entries.map((entry) => ({ opKey: entry.opKey, outcome: "saved", available: 1 })),
    }));
    mount(1);
    fireEvent.click(screen.getByRole("button", { name: "add" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("Saved");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "add" }));
    expect(screen.getByRole("status")).toHaveTextContent("1 unsaved change");
    expect(screen.getByRole("status")).not.toHaveTextContent("Saved");
  });

  it("one failing line stays pending with its message", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: [
        { opKey: entries[0]!.opKey, outcome: "saved", available: 1 },
        {
          opKey: entries[1]!.opKey,
          outcome: "refused",
          message: "On hand can't go below Committed.",
          rolledBack: true,
        },
      ],
    }));
    mount(2);
    fireEvent.click(screen.getByRole("button", { name: "add" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("1 unsaved change · Saved 1");
    expect(
      screen.getByText("On hand can't go below Committed.", { exact: false }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Tee 2 · Main shop/)).toBeInTheDocument();
    // the refused one can be discarded or retried
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("is mounted, with an empty live region, when there is nothing pending", () => {
    mount();
    const status = screen.getByRole("status");
    expect(status).toBeInTheDocument();
    expect(status).toBeEmptyDOMElement();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });
});
