import { beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type {
  StockLocationDto,
  UnassignedStockLevelDto,
  VariantStockRowDto,
} from "@/lib/api/inventory";
import { formatNumber } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { StockLevelsTable } from "./stock-levels-table";

beforeEach(() => {
  expect.hasAssertions();
});

const locations: readonly StockLocationDto[] = [
  { id: "w1", name: "Main shop", status: "active" },
  { id: "w2", name: "Old depot", status: "inactive" },
];

function row(over: Partial<VariantStockRowDto> = {}): VariantStockRowDto {
  return {
    productId: "p1",
    variantId: "v1",
    productTitle: "Linen Tee",
    variantTitle: "Blue / M",
    sku: "TEE-BLU-M",
    imageUrl: null,
    tracksInventory: true,
    inventoryPolicy: "deny",
    productStatus: "published",
    levels: [{ itemId: "i1", warehouseId: "w1", onHand: 12, reserved: 3, available: 9 }],
    totals: { onHand: 12, reserved: 3, available: 9 },
    ...over,
  };
}

const untracked = row({
  productId: "p2",
  variantId: "v2",
  productTitle: "Gift card",
  variantTitle: null,
  sku: "GIFT",
  tracksInventory: false,
  levels: [],
  totals: null,
});

const unassigned: UnassignedStockLevelDto = {
  itemId: "i9",
  productId: "p1",
  warehouseId: "w1",
  onHand: 4,
  reserved: 1,
  available: 3,
};

function renderTable(
  props: Partial<React.ComponentProps<typeof StockLevelsTable>> = {},
  dictionary: Dictionary = en,
  locale: "en" | "ar" = "en",
) {
  return render(
    <StockLevelsTable
      t={dictionary}
      locale={locale}
      rows={[row()]}
      unassignedLevels={[]}
      locations={locations}
      selectedLocationId={null}
      canAdjust={false}
      {...props}
    />,
  );
}

describe("StockLevelsTable", () => {
  it("renders Product, SKU, Committed, Available, On hand and numbers via formatNumber (ar → Arabic-Indic digits)", () => {
    renderTable();
    const headers = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(headers).toEqual(["Product", "SKU", "Committed", "Available", "On hand"]);
    const body = screen.getByRole("table");
    expect(within(body).getByText("3")).toBeInTheDocument();
    expect(within(body).getByText("9")).toBeInTheDocument();
    expect(within(body).getByText("12")).toBeInTheDocument();

    cleanup();
    renderTable({}, ar, "ar");
    const arHeaders = screen.getAllByRole("columnheader").map((cell) => cell.textContent);
    expect(arHeaders).toEqual(["المنتج", "رمز المنتج", "محجوز", "متاح", "في المخزن"]);
    // The locale's own digits: Arabic-Indic where the ICU build defaults `ar` to them (formatNumber decides).
    for (const value of [3, 9, 12]) {
      expect(screen.getByText(formatNumber("ar", value))).toBeInTheDocument();
    }
    cleanup();
    renderTable(
      { rows: [row({ totals: { onHand: 1234567, reserved: 3, available: 9 } })] },
      ar,
      "ar",
    );
    expect(screen.getByText(formatNumber("ar", 1234567))).toBeInTheDocument();
    expect(formatNumber("ar", 1234567)).not.toBe("1234567");
  });

  it("untracked variant shows Not tracked and no input", () => {
    renderTable({ rows: [untracked], canAdjust: true, selectedLocationId: "w1" });
    expect(screen.getByText("Not tracked")).toBeInTheDocument();
    expect(document.body.querySelector("input, button, select, textarea")).toBeNull();
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
  });

  it("All locations is read-only and shows the choose-a-location hint", () => {
    renderTable({ canAdjust: true });
    expect(screen.getByText("Choose a location to edit")).toBeInTheDocument();
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
    // totals over the active locations
    expect(document.body.querySelector('[data-stock-cell="available"]')).toHaveTextContent("9");
  });

  it("one chosen active location shows editable 0 for a tracked variant with no row", () => {
    renderTable({
      rows: [row({ levels: [], totals: { onHand: 0, reserved: 0, available: 0 } })],
      selectedLocationId: "w1",
      canAdjust: true,
    });
    const available = document.body.querySelector('[data-stock-cell="available"]');
    expect(available).toHaveAttribute("data-editable", "true");
    expect(available).toHaveTextContent("0");
    expect(document.body.querySelector('[data-stock-cell="onHand"]')).toHaveAttribute(
      "data-editable",
      "true",
    );
    expect(document.body.querySelector('[data-stock-cell="committed"]')).toHaveAttribute(
      "data-editable",
      "false",
    );
    expect(screen.queryByText("Choose a location to edit")).not.toBeInTheDocument();
  });

  it("shows the chosen location's own numbers, not the totals", () => {
    renderTable({
      rows: [
        row({
          levels: [
            { itemId: "i1", warehouseId: "w1", onHand: 12, reserved: 3, available: 9 },
            { itemId: "i2", warehouseId: "w3", onHand: 100, reserved: 50, available: 50 },
          ],
          totals: { onHand: 112, reserved: 53, available: 59 },
        }),
      ],
      selectedLocationId: "w1",
      canAdjust: true,
    });
    expect(document.body.querySelector('[data-stock-cell="available"]')).toHaveTextContent("9");
    expect(document.body.querySelector('[data-stock-cell="onHand"]')).toHaveTextContent("12");
  });

  it("an inactive location is read-only and says why", () => {
    renderTable({ selectedLocationId: "w2", canAdjust: true });
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
    expect(
      screen.getByText("This location is inactive, so its stock can't be edited."),
    ).toBeInTheDocument();
  });

  it("an unassigned level renders once as 'Not assigned to a variant', read-only, outside the variant paging", () => {
    renderTable({
      rows: [row(), row({ variantId: "v1b", variantTitle: "Blue / L", sku: "TEE-BLU-L" })],
      // the same physical item twice must still render once
      unassignedLevels: [unassigned, unassigned],
      selectedLocationId: "w1",
      canAdjust: true,
    });
    const labels = screen.getAllByText("Not assigned to a variant");
    expect(labels).toHaveLength(1);
    const unassignedRow = labels[0]!.closest("tr")!;
    expect(unassignedRow.querySelector('[data-editable="true"]')).toBeNull();
    expect(unassignedRow.querySelector("input, button")).toBeNull();
    expect(within(unassignedRow).getByText("4")).toBeInTheDocument();
    // it follows the product's first visible row
    const rows = screen.getAllByRole("row");
    expect(rows[1]).toHaveTextContent("Blue / M");
    expect(rows[2]).toBe(unassignedRow);
  });

  it("names the location of an unassigned level under All locations", () => {
    renderTable({ unassignedLevels: [unassigned] });
    const unassignedRow = screen.getByText("Not assigned to a variant").closest("tr")!;
    expect(within(unassignedRow).getByText("Main shop")).toBeInTheDocument();
  });

  it("product title links to /products/<id>; brand-like names sit in <bdi dir=auto>; SKU in dir=ltr", () => {
    renderTable();
    const link = screen.getByRole("link", { name: "Linen Tee" });
    expect(link).toHaveAttribute("href", "/products/p1");
    const bdi = link.querySelector('bdi[dir="auto"]');
    expect(bdi).toHaveTextContent("Linen Tee");
    expect(screen.getByText("Blue / M").closest('bdi[dir="auto"]')).not.toBeNull();
    const sku = screen.getByText("TEE-BLU-M");
    expect(sku).toHaveAttribute("dir", "ltr");
  });

  it("viewer: no editable cell, no stock control anywhere in document.body (portals included)", () => {
    renderTable({ rows: [row(), untracked], selectedLocationId: "w1", canAdjust: false });
    expect(document.body.querySelector('[data-editable="true"]')).toBeNull();
    expect(
      document.body.querySelector("input, button, select, textarea, [role=button], [role=dialog]"),
    ).toBeNull();
    expect(screen.queryByText("Choose a location to edit")).not.toBeInTheDocument();
  });
});
