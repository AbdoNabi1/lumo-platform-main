import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SaveStockBatchResult, StockEntryOutcome } from "@/lib/inventory/stock-batch";
import type { StockDraftInput } from "@/lib/inventory/stock-draft-reducer";
import { resetStockDraftStores } from "@/lib/inventory/stock-draft-store";
import { en } from "@/messages/en";
import { PendingBar } from "./pending-bar";
import Link from "next/link";
import { StockCell } from "./stock-cell";
import { StockDraftProvider, useStockDrafts } from "./stock-draft-context";

const mocks = vi.hoisted(() => ({
  save: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/app/inventory/actions", () => ({
  saveStockBatchAction: mocks.save,
  loadAdjustmentsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(""),
}));

const cellA: StockDraftInput = {
  productId: "p1",
  variantId: "v1",
  warehouseId: "w1",
  mode: "available",
  value: 7,
  reason: "correction",
  note: "",
  label: "Linen Tee · Main shop",
};
const cellB: StockDraftInput = {
  ...cellA,
  variantId: "v2",
  mode: "delta",
  value: -2,
  reason: "damaged",
  label: "Linen Tee · Blue · Main shop",
};
const cellAOtherLocation: StockDraftInput = {
  ...cellA,
  warehouseId: "w2",
  label: "Linen Tee · Depot",
};

let opCounter = 0;
beforeEach(() => {
  expect.hasAssertions();
  resetStockDraftStores();
  mocks.save.mockReset();
  mocks.push.mockReset();
  mocks.refresh.mockReset();
  opCounter = 0;
  window.history.pushState({}, "", "/inventory");
  vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(
    () => `op-${++opCounter}` as unknown as ReturnType<typeof crypto.randomUUID>,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Harness() {
  const drafts = useStockDrafts();
  return (
    <div>
      <button type="button" onClick={() => drafts.upsert(cellA)}>
        add A
      </button>
      <button type="button" onClick={() => drafts.upsert(cellB)}>
        add B
      </button>
      <button type="button" onClick={() => drafts.upsert(cellAOtherLocation)}>
        add A at depot
      </button>
      <button type="button" onClick={() => drafts.requestNavigate("/orders")}>
        push orders
      </button>
      <button type="button" onClick={() => void drafts.save()} disabled={drafts.state.saving}>
        save
      </button>
      <Link href="/products">Products</Link>
      <Link href="/inventory?q=tee">Same screen</Link>
      <ul data-testid="entries">
        {[...drafts.state.entries.values()].map((entry) => (
          <li key={entry.opKey}>
            {`${entry.variantId}@${entry.warehouseId}|${entry.attempt}|${entry.opKey}|${entry.error ?? ""}`}
          </li>
        ))}
      </ul>
      <PendingBar locale="en" />
    </div>
  );
}

function mount(key = "tenant-a:staff-1") {
  return render(
    <StockDraftProvider sessionKey={key} copy={en.stockAdjust}>
      <Harness />
    </StockDraftProvider>,
  );
}

const entriesText = () =>
  within(screen.getByTestId("entries"))
    .queryAllByRole("listitem")
    .map((item) => item.textContent);

const saved = (opKey: string): StockEntryOutcome => ({ opKey, outcome: "saved", available: 1 });

describe("StockDraftProvider", () => {
  it("shows refreshed server stock without reapplying an unresolved delta and replays the key", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: [{ opKey: entries[0]!.opKey, outcome: "unknown", message: "Lost" }],
    }));
    const view = (onHand: number) => (
      <StockDraftProvider sessionKey="delta-test" copy={en.stockAdjust}>
        <Harness />
        <table>
          <tbody>
            <tr>
              <StockCell
                column="onHand"
                value={onHand}
                locale="en"
                editable
                target={{
                  productId: "p1",
                  variantId: "v2",
                  warehouseId: "w1",
                  productTitle: "Linen Tee",
                  variantTitle: "Blue",
                  locationName: "Main shop",
                  current: { onHand, reserved: 0 },
                }}
              />
            </tr>
          </tbody>
        </table>
      </StockDraftProvider>
    );
    const rendered = render(view(10));
    fireEvent.click(screen.getByRole("button", { name: "add B" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await waitFor(() => expect(entriesText()[0]).toContain("unknown"));
    rendered.rerender(view(8));
    expect(document.querySelector('[data-stock-cell="onHand"]')).toHaveTextContent("8");
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
    expect(mocks.save.mock.calls[1]?.[0].entries[0].opKey).toBe(
      mocks.save.mock.calls[0]?.[0].entries[0].opKey,
    );
  });
  it("uses a fresh key for direct retry after a rolled-back concurrency refusal", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: entries.map(({ opKey }) =>
        opKey === "op-1"
          ? { opKey, outcome: "refused", message: "Concurrency", rolledBack: true }
          : saved(opKey),
      ),
    }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await waitFor(() => expect(entriesText()[0]).toContain("refused"));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await waitFor(() => expect(entriesText()).toEqual([]));
    expect(mocks.save.mock.calls[1]?.[0].entries[0].opKey).not.toBe("op-1");
  });
  it("two locations keep separate entries", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "add A at depot" }));
    expect(entriesText()).toHaveLength(2);
    expect(entriesText().join(" ")).toContain("v1@w1");
    expect(entriesText().join(" ")).toContain("v1@w2");
  });

  it("drafts survive search, location and page changes (provider mounted above the page)", () => {
    const { rerender } = mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    // the page re-renders with other props / a new key under the SAME provider
    rerender(
      <StockDraftProvider sessionKey="tenant-a:staff-1" copy={en.stockAdjust}>
        <div key="page-2">
          <Harness />
        </div>
      </StockDraftProvider>,
    );
    expect(entriesText()).toHaveLength(1);
  });

  it("browser-history departure keeps drafts (navigation-persistent owner)", () => {
    const first = mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    const before = entriesText();
    first.unmount();
    expect(screen.queryByTestId("entries")).not.toBeInTheDocument();

    mount();
    expect(entriesText()).toEqual(before);
    expect(screen.getByRole("status")).toHaveTextContent("1 unsaved change");
  });

  it("another session never sees the previous session's drafts", () => {
    const first = mount("tenant-a:staff-1");
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    first.unmount();
    mount("tenant-a:staff-2");
    expect(entriesText()).toEqual([]);
  });

  it("save disables controls and blocks double submit", async () => {
    let finish: (result: SaveStockBatchResult) => void = () => undefined;
    mocks.save.mockImplementation(
      () => new Promise<SaveStockBatchResult>((resolve) => (finish = resolve)),
    );
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "save" })).toBeDisabled();
    expect(
      within(screen.getByRole("status").closest("[data-pending-bar]") as HTMLElement).getByRole(
        "button",
        { name: /Saving/ },
      ),
    ).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Saving…");
    const batch = mocks.save.mock.calls[0]?.[0] as { entries: { opKey: string }[] };
    expect(batch.entries).toHaveLength(1);

    await act(async () => {
      finish({ status: "ok", results: [saved(batch.entries[0]!.opKey)] });
    });
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved"));
    expect(entriesText()).toEqual([]);
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("partial failures: saved removed, refused/unknown stay with messages", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: [
        saved(entries[0]!.opKey),
        {
          opKey: entries[1]!.opKey,
          outcome: "refused",
          message: "On hand can't go below Committed.",
          rolledBack: true,
        },
        { opKey: entries[2]!.opKey, outcome: "unknown", message: "Couldn't confirm" },
      ],
    }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "add B" }));
    fireEvent.click(screen.getByRole("button", { name: "add A at depot" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));

    await waitFor(() => expect(entriesText()).toHaveLength(2));
    const rows = entriesText();
    expect(rows[0]).toContain("v2@w1|refused|op-2|On hand can't go below Committed.");
    expect(rows[1]).toContain("v1@w2|unknown|op-3|Couldn't confirm");
    expect(screen.getByRole("status")).toHaveTextContent("2 unsaved changes · Saved 1");
    // each failure names its change
    expect(screen.getByText(/Linen Tee · Blue · Main shop/)).toBeInTheDocument();
  });

  it("every app-owned departure opens the real discard Dialog; Cancel/Escape keep drafts and restore focus", async () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));

    // a link to another screen
    const link = screen.getByRole("link", { name: "Products" });
    fireEvent.click(link);
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Discard 1 unsaved changes?")).toBeInTheDocument();
    expect(mocks.push).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(entriesText()).toHaveLength(1);
    await waitFor(() => expect(link).toHaveFocus());

    // a programmatic push
    const pushButton = screen.getByRole("button", { name: "push orders" });
    pushButton.focus();
    fireEvent.click(pushButton);
    dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.push).not.toHaveBeenCalled();
    expect(entriesText()).toHaveLength(1);
    await waitFor(() => expect(pushButton).toHaveFocus());

    // the bar's Discard asks too, and stays on the page
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(entriesText()).toHaveLength(1);
  });

  it("a link or push within /inventory (filters, pagination) keeps drafts without asking", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    const link = screen.getByRole("link", { name: "Same screen" });
    let interceptedByProvider = true;
    link.addEventListener("click", (event) => {
      // the provider's capture handler ran first: it must have left this click alone
      interceptedByProvider = event.defaultPrevented;
      event.preventDefault(); // keep jsdom from "navigating"
    });
    fireEvent.click(link);
    expect(interceptedByProvider).toBe(false);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(entriesText()).toHaveLength(1);
  });

  it("confirm discards never-attempted and refused drafts only, then navigates", async () => {
    mocks.save.mockImplementation(async ({ entries }: { entries: { opKey: string }[] }) => ({
      status: "ok",
      results: [{ opKey: entries[0]!.opKey, outcome: "unknown", message: "Couldn't confirm" }],
    }));
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    await waitFor(() => expect(entriesText()[0]).toContain("|unknown|"));
    fireEvent.click(screen.getByRole("button", { name: "add B" }));

    fireEvent.click(screen.getByRole("link", { name: "Products" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Discard 1 unsaved changes?")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));

    await waitFor(() => expect(mocks.push).toHaveBeenCalledWith("/products"));
    // the unresolved (sent) change stays; the never-sent one is gone
    expect(entriesText()).toHaveLength(1);
    expect(entriesText()[0]).toContain("v1@w1|unknown|op-1");
  });

  it("with only an unresolved change pending a departure does not ask: it cannot be discarded", () => {
    mocks.save.mockResolvedValue({
      status: "ok",
      results: [{ opKey: "op-1", outcome: "unknown", message: "?" }],
    });
    mount();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    fireEvent.click(screen.getByRole("button", { name: "save" }));
    return waitFor(() => expect(entriesText()[0]).toContain("|unknown|")).then(() => {
      fireEvent.click(screen.getByRole("button", { name: "push orders" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mocks.push).toHaveBeenCalledWith("/orders");
    });
  });

  it("registers beforeunload only while something is pending", () => {
    const add = vi.spyOn(window, "addEventListener");
    mount();
    expect(add.mock.calls.some(([type]) => type === "beforeunload")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    expect(add.mock.calls.some(([type]) => type === "beforeunload")).toBe(true);
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("bar and status stay mounted through focus restoration even at zero", async () => {
    mount();
    const status = screen.getByRole("status");
    expect(status).toBeInTheDocument();
    expect(status).toHaveTextContent("");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "add A" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(entriesText()).toEqual([]));
    // the very same status node is still there, at zero
    expect(screen.getByRole("status")).toBe(status);
  });

  describe("preserved uncertainty (R12-B)", () => {
    it("commit + lost response → 401 → renewed authorization → retry of the SAME key and body", async () => {
      mocks.save
        .mockResolvedValueOnce({
          status: "ok",
          results: [{ opKey: "op-1", outcome: "unknown", message: "lost" }],
        })
        .mockResolvedValueOnce({
          status: "ok",
          results: [
            {
              opKey: "op-1",
              outcome: "refused",
              message: "Your session has ended.",
              rolledBack: false,
            },
          ],
        })
        .mockResolvedValueOnce({ status: "ok", results: [saved("op-1")] });
      const view = mount();
      fireEvent.click(screen.getByRole("button", { name: "add A" }));
      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(entriesText()[0]).toContain("|unknown|op-1"));

      // departure and return between attempts: the owner survives
      view.unmount();
      mount();
      expect(entriesText()[0]).toContain("|unknown|op-1");

      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(entriesText()[0]).toContain(en.stockAdjust.bar.blockedRetry));
      expect(entriesText()[0]).toContain("|unknown|op-1|");

      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(entriesText()).toEqual([]));

      const [first, second, third] = mocks.save.mock.calls.map((call) => call[0]);
      expect(second).toEqual(first);
      expect(third).toEqual(first);
      expect(JSON.stringify(first)).toContain('"opKey":"op-1"');
    });

    it("in-flight CONFLICT → top-level permission refusal → retry keeps unknown and the frozen request", async () => {
      mocks.save
        .mockResolvedValueOnce({
          status: "ok",
          results: [{ opKey: "op-1", outcome: "unknown", message: "in flight" }],
        })
        .mockResolvedValueOnce({
          status: "forbidden",
          message: "You don't have permission to change stock.",
        })
        .mockResolvedValueOnce({ status: "ok", results: [saved("op-1")] });
      mount();
      fireEvent.click(screen.getByRole("button", { name: "add A" }));
      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(entriesText()[0]).toContain("|unknown|"));

      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(mocks.save).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(entriesText()[0]).toContain(en.stockAdjust.bar.blockedRetry));
      expect(entriesText()[0]).toContain("|unknown|op-1|");

      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(entriesText()).toEqual([]));
      expect(mocks.save.mock.calls[2]?.[0]).toEqual(mocks.save.mock.calls[0]?.[0]);
    });

    it("a first never-sent role denial is a definitive refusal of that draft", async () => {
      mocks.save.mockResolvedValueOnce({
        status: "forbidden",
        message: "You don't have permission to change stock.",
      });
      mount();
      fireEvent.click(screen.getByRole("button", { name: "add A" }));
      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() =>
        expect(entriesText()[0]).toContain("|refused|op-1|You don't have permission"),
      );
      // editable again with a fresh key
      fireEvent.click(screen.getByRole("button", { name: "add A" }));
      expect(entriesText()[0]).toContain("|never|op-2|");
    });

    it("a thrown action call leaves the change unknown, never saved", async () => {
      mocks.save.mockRejectedValueOnce(new Error("network"));
      mount();
      fireEvent.click(screen.getByRole("button", { name: "add A" }));
      fireEvent.click(screen.getByRole("button", { name: "save" }));
      await waitFor(() => expect(entriesText()[0]).toContain("|unknown|op-1|"));
      expect(screen.getByRole("status")).toHaveTextContent("1 unsaved change");
    });
  });
});
