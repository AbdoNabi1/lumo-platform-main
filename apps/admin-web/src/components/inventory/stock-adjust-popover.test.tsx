import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { resetStockDraftStores } from "@/lib/inventory/stock-draft-store";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { StockCell } from "./stock-cell";
import { StockDraftProvider, useStockDrafts } from "./stock-draft-context";
import type { StockCellTarget } from "./stock-adjust-popover";

vi.mock("@/app/inventory/actions", () => ({
  saveStockBatchAction: vi.fn(),
  loadAdjustmentsAction: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/inventory",
  useSearchParams: () => new URLSearchParams(""),
}));

// onHand 10, reserved 3 → available 7 (the plan's worked example)
const target: StockCellTarget = {
  productId: "p1",
  variantId: "v1",
  warehouseId: "w1",
  productTitle: "Linen Tee",
  variantTitle: "Blue / M",
  locationName: "Main shop",
  current: { onHand: 10, reserved: 3 },
};

beforeEach(() => {
  expect.hasAssertions();
  resetStockDraftStores();
});
afterEach(cleanup);

function Drafts() {
  const { state } = useStockDrafts();
  return (
    <ul data-testid="drafts">
      {[...state.entries.values()].map((entry) => (
        <li key={entry.opKey}>
          {JSON.stringify({
            mode: entry.mode,
            value: entry.value,
            reason: entry.reason,
            note: entry.note,
            label: entry.label,
          })}
        </li>
      ))}
    </ul>
  );
}

function renderCell(
  column: "available" | "onHand" = "available",
  dictionary: Dictionary = en,
  locale: "en" | "ar" = "en",
  t: Dictionary["stockAdjust"] = dictionary.stockAdjust,
) {
  const value = column === "available" ? 7 : 10;
  return render(
    <StockDraftProvider sessionKey="tenant-a:staff-1" copy={t}>
      <table>
        <tbody>
          <tr>
            <StockCell column={column} value={value} locale={locale} editable target={target} />
          </tr>
        </tbody>
      </table>
      <Drafts />
    </StockDraftProvider>,
  );
}

const drafts = () =>
  within(screen.getByTestId("drafts"))
    .queryAllByRole("listitem")
    .map((item) => JSON.parse(item.textContent ?? "{}") as Record<string, unknown>);

function open(column: "available" | "onHand" = "available") {
  fireEvent.click(
    screen.getByRole("button", {
      name: new RegExp(
        column === "available" ? "Change available quantity" : "Change on-hand quantity",
      ),
    }),
  );
  return screen.getByRole("dialog");
}

function type(dialog: HTMLElement, text: string) {
  fireEvent.change(
    within(dialog).getByRole("textbox", { name: /New quantity|Amount to add or remove/ }),
    {
      target: { value: text },
    },
  );
}

function stage(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: "Add to changes" }));
}

describe("StockAdjustPopover", () => {
  it("Set to 7 on available 4 → draft {mode available, value 7, reason correction}", () => {
    cleanup();
    render(
      <StockDraftProvider sessionKey="tenant-a:staff-1" copy={en.stockAdjust}>
        <table>
          <tbody>
            <tr>
              <StockCell
                column="available"
                value={4}
                locale="en"
                editable
                target={{ ...target, current: { onHand: 7, reserved: 3 } }}
              />
            </tr>
          </tbody>
        </table>
        <Drafts />
      </StockDraftProvider>,
    );
    const dialog = open();
    type(dialog, "7");
    stage(dialog);
    expect(drafts()).toEqual([
      {
        mode: "available",
        value: 7,
        reason: "correction",
        note: "",
        label: "Linen Tee · Blue / M · Main shop",
      },
    ]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("Adjust by -2 with Damaged → {delta -2, damaged}", () => {
    renderCell();
    const dialog = open();
    fireEvent.click(within(dialog).getByRole("tab", { name: "Adjust by" }));
    type(dialog, "-2");
    fireEvent.change(within(dialog).getByLabelText("Reason"), { target: { value: "damaged" } });
    fireEvent.change(within(dialog).getByLabelText(/Note/), { target: { value: "cracked" } });
    stage(dialog);
    expect(drafts()).toMatchObject([
      { mode: "delta", value: -2, reason: "damaged", note: "cracked" },
    ]);
  });

  it("the On hand column stages an onHand Set to", () => {
    renderCell("onHand");
    const dialog = open("onHand");
    type(dialog, "5");
    stage(dialog);
    expect(drafts()).toMatchObject([{ mode: "onHand", value: 5 }]);
  });

  it("lists the seven reasons with Correction first", () => {
    renderCell();
    const dialog = open();
    const options = within(within(dialog).getByLabelText("Reason")).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Correction",
      "Count",
      "Received",
      "Return restock",
      "Damaged",
      "Theft or loss",
      "Promotion or donation",
    ]);
    expect(within(dialog).getByLabelText("Reason")).toHaveValue("correction");
  });

  it("typing ٣ → 3; pasting -٢ → delta -2; +۵ → 5", () => {
    renderCell();
    let dialog = open();
    const field = () => within(dialog).getByRole("textbox", { name: /New quantity/ });
    type(dialog, "٣");
    expect(field()).toHaveValue("3");
    stage(dialog);
    expect(drafts()).toMatchObject([{ mode: "available", value: 3 }]);

    dialog = open();
    fireEvent.click(within(dialog).getByRole("tab", { name: "Adjust by" }));
    const delta = () => within(dialog).getByRole("textbox", { name: /Amount to add or remove/ });
    fireEvent.paste(delta(), { clipboardData: { getData: () => "-٢" } });
    type(dialog, "-٢");
    expect(delta()).toHaveValue("-2");
    stage(dialog);
    expect(drafts()).toMatchObject([{ mode: "delta", value: -2 }]);

    dialog = open();
    fireEvent.click(within(dialog).getByRole("tab", { name: "Adjust by" }));
    type(dialog, "+۵");
    expect(delta()).toHaveValue("+5");
    stage(dialog);
    expect(drafts()).toMatchObject([{ mode: "delta", value: 5 }]);
  });

  it("fraction, letters and negative absolute show a localized field error and make no draft", () => {
    renderCell();
    const dialog = open();
    for (const bad of ["2.5", "abc", "-1", "", "٢٫٥"]) {
      type(dialog, bad);
      stage(dialog);
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Enter a whole number, 0 or more.",
      );
      expect(drafts()).toEqual([]);
    }
    type(dialog, "2147483648");
    stage(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("That number is too large.");

    fireEvent.click(within(dialog).getByRole("tab", { name: "Adjust by" }));
    for (const bad of ["1.5", "--1", "x", ""]) {
      type(dialog, bad);
      stage(dialog);
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "Enter a whole number, like 5 or -2.",
      );
    }
    expect(drafts()).toEqual([]);
  });

  it("On hand Set to below Committed is rejected client-side with the localized message", () => {
    renderCell("onHand");
    let dialog = open("onHand");
    type(dialog, "2");
    stage(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "On hand can't go below Committed (3).",
    );
    expect(drafts()).toEqual([]);
    type(dialog, "3");
    stage(dialog);
    expect(drafts()).toMatchObject([{ mode: "onHand", value: 3 }]);

    // Adjust by that would cross Committed or zero
    dialog = open("onHand");
    fireEvent.click(within(dialog).getByRole("tab", { name: "Adjust by" }));
    type(dialog, "-8");
    stage(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "On hand can't go below Committed (3).",
    );
    type(dialog, "-11");
    stage(dialog);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("That would take On hand below 0.");
  });

  it("Arabic message with Arabic-Indic digits for the Committed number", () => {
    renderCell("onHand", ar, "ar");
    cleanup();
    render(
      <StockDraftProvider sessionKey="tenant-a:staff-1" copy={ar.stockAdjust}>
        <table>
          <tbody>
            <tr>
              <StockCell column="onHand" value={10} locale="ar" editable target={target} />
            </tr>
          </tbody>
        </table>
        <Drafts />
      </StockDraftProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: new RegExp(ar.stockAdjust.editOnHand) }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("tab", { name: "خليه" })).toBeInTheDocument();
    expect(within(dialog).getByRole("tab", { name: "غيّر بـ" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("السبب")).toBeInTheDocument();
    fireEvent.change(within(dialog).getByRole("textbox", { name: ar.stockAdjust.setToLabel }), {
      target: { value: "٢" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: ar.stockAdjust.stage }));
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      ar.stockAdjust.errors.belowCommitted.replace(
        "{reserved}",
        new Intl.NumberFormat("ar").format(3),
      ),
    );
  });

  it("typing the number that is already there stages nothing and drops a pending change", () => {
    renderCell();
    let dialog = open();
    type(dialog, "9");
    stage(dialog);
    expect(drafts()).toHaveLength(1);
    dialog = open();
    type(dialog, "7");
    stage(dialog);
    expect(drafts()).toEqual([]);
  });

  it("a pending change shows its result and a Pending chip; re-opening starts from it and it can be removed", () => {
    renderCell();
    let dialog = open();
    type(dialog, "9");
    stage(dialog);
    expect(screen.getByText("Pending")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Change available quantity/ })).toHaveTextContent(
      "9",
    );

    dialog = open();
    expect(within(dialog).getByRole("textbox", { name: /New quantity/ })).toHaveValue("9");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove this change" }));
    expect(drafts()).toEqual([]);
    expect(screen.queryByText("Pending")).not.toBeInTheDocument();
  });

  it("the other column's pending Set to does not leak its number into this column", () => {
    renderCell("available");
    let dialog = open("available");
    type(dialog, "9");
    stage(dialog);
    cleanup();
    // same store, the On hand cell: the pending draft is for Available, so no number is carried over
    render(
      <StockDraftProvider sessionKey="tenant-a:staff-1" copy={en.stockAdjust}>
        <table>
          <tbody>
            <tr>
              <StockCell column="onHand" value={10} locale="en" editable target={target} />
            </tr>
          </tbody>
        </table>
        <Drafts />
      </StockDraftProvider>,
    );
    dialog = open("onHand");
    expect(within(dialog).getByRole("textbox", { name: /New quantity/ })).toHaveValue("");
  });

  it("viewer: no popover — a non-editable cell is plain text", () => {
    cleanup();
    render(
      <StockDraftProvider sessionKey="tenant-a:staff-1" copy={en.stockAdjust}>
        <table>
          <tbody>
            <tr>
              <StockCell column="available" value={7} locale="en" editable={false} />
            </tr>
          </tbody>
        </table>
      </StockDraftProvider>,
    );
    expect(document.body.querySelector("button, input, [role=dialog]")).toBeNull();
    expect(screen.getByText("7")).toHaveAttribute("data-editable", "false");
  });
});
