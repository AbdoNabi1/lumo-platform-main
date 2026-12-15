import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { OrderSummaryToggle } from "./order-summary-toggle";

function renderToggle() {
  return render(
    <OrderSummaryToggle label="Order summary" total={<span>EGP 260.00</span>}>
      <ul>
        <li>Linen throw</li>
      </ul>
    </OrderSummaryToggle>,
  );
}

describe("OrderSummaryToggle (the mobile summary bar)", () => {
  it("is collapsed by default: the button says aria-expanded=false and the panel is hidden below lg", () => {
    expect.hasAssertions();
    renderToggle();

    const button = screen.getByRole("button", { name: /Order summary/ });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("type", "button");
    const panel = screen.getByRole("complementary", { name: "Order summary" });
    expect(panel).toHaveClass("hidden", "lg:block");
    expect(button).toHaveAttribute("aria-controls", panel.id);
  });

  it("opens on click and closes on the next one", () => {
    expect.hasAssertions();
    renderToggle();
    const button = screen.getByRole("button", { name: /Order summary/ });

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("complementary", { name: "Order summary" })).toHaveClass("block");
    expect(screen.getByRole("complementary", { name: "Order summary" })).not.toHaveClass("hidden");

    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("complementary", { name: "Order summary" })).toHaveClass("hidden");
  });

  it("shows the total on the bar and renders the summary exactly once (one DOM copy)", () => {
    expect.hasAssertions();
    renderToggle();

    expect(screen.getByRole("button", { name: /Order summary/ })).toHaveTextContent("EGP 260.00");
    expect(screen.getAllByText("Linen throw")).toHaveLength(1);
    expect(screen.getAllByRole("complementary")).toHaveLength(1);
  });

  it("the bar is for small screens only; the panel is sticky on large ones", () => {
    expect.hasAssertions();
    renderToggle();

    expect(screen.getByRole("button", { name: /Order summary/ })).toHaveClass("lg:hidden");
    expect(screen.getByRole("complementary")).toHaveClass("lg:sticky", "lg:top-6");
  });
});
