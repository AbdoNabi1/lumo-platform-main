import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { en } from "@/messages/en";
import { NO_STOCK_ACTIONS, stockActionPermissionsFor } from "@/lib/inventory/stock-permissions";
import { InventoryView } from "./inventory-view";

vi.mock("@/app/inventory/actions", () => ({
  addLocationAction: vi.fn(),
  deactivateLocationAction: vi.fn(),
  transferStockAction: vi.fn(),
  reserveStockAction: vi.fn(),
  releaseReservationAction: vi.fn(),
  commitReservationAction: vi.fn(),
}));

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(cleanup);

const t = en.inventoryPage;
const warehouses = [{ id: "w1", code: "SHOP", name: "Main shop", status: "active" }];
const admin = stockActionPermissionsFor("admin");
const stock = <div data-testid="stock-slot">stock table</div>;

describe("InventoryView", () => {
  it("keeps the id-based tools away from merchants", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={admin}
        stock={stock}
      />,
    );

    expect(screen.getByText(t.locationsTitle)).toBeInTheDocument();
    expect(container.querySelector("details")).toBeNull();
    expect(screen.queryByText(t.transferTitle)).not.toBeInTheDocument();
  });

  it("table is not behind showAdvanced", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={admin}
        stock={stock}
      />,
    );

    expect(screen.getByTestId("stock-slot")).toBeInTheDocument();
    expect(container.querySelector("details")).toBeNull();
    expect(screen.getByText(en.inventoryLevels.help)).toBeInTheDocument();
  });

  it("LocationsCard is the secondary card: the stock table comes first", () => {
    render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={admin}
        stock={stock}
      />,
    );

    const slot = screen.getByTestId("stock-slot");
    const locationsTitle = screen.getByText(t.locationsTitle);
    expect(
      slot.compareDocumentPosition(locationsTitle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("shows the stock table, then Locations, then the id-based tools under a collapsed Advanced section for the platform team", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={admin}
        stock={stock}
        showAdvanced
      />,
    );

    const locationsTitle = screen.getByText(t.locationsTitle);
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
    expect(details!.querySelector("summary")).toHaveTextContent(t.advanced);
    expect(
      locationsTitle.compareDocumentPosition(details!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(details!.textContent).toContain(t.transferTitle);
    expect(details!.textContent).toContain(t.reservationsTitle);
    expect(screen.getByTestId("stock-slot")).toBeInTheDocument();
  });

  it("viewer: no Add location, no Deactivate, no Advanced forms even with platform tools", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={stockActionPermissionsFor("viewer")}
        stock={stock}
        showAdvanced
      />,
    );

    expect(screen.getByText("Main shop")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.addLocation })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t.deactivate })).not.toBeInTheDocument();
    expect(container.querySelector("details")).toBeNull();
    expect(document.body.textContent).not.toContain(t.transferTitle);
    expect(document.body.textContent).not.toContain(t.reservationsTitle);
  });

  it("unknown role fails closed", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={stockActionPermissionsFor("owner")}
        stock={stock}
        showAdvanced
      />,
    );

    expect(stockActionPermissionsFor("owner")).toEqual(NO_STOCK_ACTIONS);
    expect(screen.queryByRole("button", { name: t.addLocation })).not.toBeInTheDocument();
    expect(container.querySelector("details")).toBeNull();
  });

  it("no longer offers the id-typed register and deactivate forms", () => {
    render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "ok", items: warehouses }}
        permissions={admin}
        stock={stock}
      />,
    );

    expect(screen.queryByText("Register warehouse")).not.toBeInTheDocument();
    expect(screen.queryByText("Deactivate warehouse")).not.toBeInTheDocument();
  });

  it("shows an error state, still with Advanced, when the locations could not be loaded", () => {
    const { container } = render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "error" }}
        permissions={admin}
        stock={stock}
        showAdvanced
      />,
    );

    expect(screen.getByText(t.locationsError)).toBeInTheDocument();
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByTestId("stock-slot")).toBeInTheDocument();
  });

  it("shows a not-allowed state when the staff member cannot read locations", () => {
    render(
      <InventoryView
        t={en}
        warehouses={{ outcome: "unauthorized" }}
        permissions={NO_STOCK_ACTIONS}
        stock={stock}
      />,
    );

    expect(screen.getByText(t.locationsUnauthorized)).toBeInTheDocument();
  });
});
