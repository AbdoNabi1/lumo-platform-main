import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { MERCHANT_STATUSES, merchantStatusLabel } from "@/lib/platform/merchant-status";
import { StatusBadge, statusBadgeVariant } from "./status-badge";

beforeEach(() => {
  expect.hasAssertions();
});

describe("StatusBadge", () => {
  it("maps active→success, suspended→warning, cancelled→destructive", () => {
    expect(statusBadgeVariant("active")).toBe("success");
    expect(statusBadgeVariant("suspended")).toBe("warning");
    expect(statusBadgeVariant("cancelled")).toBe("destructive");
  });

  it.each([
    ["active", "bg-success-subtle"],
    ["suspended", "bg-warning-subtle"],
    ["cancelled", "bg-destructive-subtle"],
  ] as const)("renders %s with the %s token", (status, token) => {
    render(<StatusBadge status={status} label={merchantStatusLabel(en, status)} />);
    const badge = screen.getByText(merchantStatusLabel(en, status));
    expect(badge).toHaveClass(token);
  });

  it("never renders suspended with the success or destructive colours", () => {
    render(<StatusBadge status="suspended" label={en.merchants.status.suspended} />);
    const badge = screen.getByText(en.merchants.status.suspended);
    expect(badge).not.toHaveClass("bg-success-subtle");
    expect(badge).not.toHaveClass("bg-destructive-subtle");
  });

  it("shows the label it is given, in either language", () => {
    for (const status of MERCHANT_STATUSES) {
      const { unmount } = render(
        <StatusBadge status={status} label={ar.merchants.status[status]} />,
      );
      expect(screen.getByText(ar.merchants.status[status])).toBeInTheDocument();
      unmount();
    }
  });
});
