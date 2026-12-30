import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

/** A mixed code in the page's heading, beside the status badge. */
const locale = vi.hoisted(() => ({ value: "en" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: locale.value }) }),
}));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/discounts/editor/discount-editor", () => ({ DiscountEditor: () => null }));
vi.mock("@/components/discounts/discount-status-badge", () => ({
  DiscountStatusBadge: () => null,
}));
vi.mock("@/lib/api/discounts", () => ({
  fetchDiscount: async () => ({
    outcome: "ok",
    discount: { id: "d-1", code: "خصم-10", title: "خصم", status: "active" },
  }),
}));
vi.mock("@/lib/api/store-settings", () => ({
  storeSettingsOrDefaults: async () => ({ currency: "EGP", timezone: "Africa/Cairo" }),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("@/lib/discounts/form", () => ({ formValuesFromDto: () => ({}) }));
vi.mock("@/lib/discounts/target-labels", () => ({ resolveTargetLabels: async () => new Map() }));

const { default: DiscountPage } = await import("./page");

beforeEach(() => {
  expect.hasAssertions();
});

describe.each(["en", "ar"])("the discount page's heading (%s)", (language) => {
  it("isolates a mixed code from the direction of the line", async () => {
    locale.value = language;
    render(await DiscountPage({ params: Promise.resolve({ discountId: "d-1" }) }));
    expect(screen.getByText("خصم-10").tagName).toBe("BDI");
  });
});
