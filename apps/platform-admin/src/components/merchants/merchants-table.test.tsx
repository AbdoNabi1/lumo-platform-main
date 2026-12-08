import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformMerchantRow } from "@/lib/api/platform";
import { formatUtcDateTime } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { MerchantsTable } from "./merchants-table";

vi.mock("next/link", () => import("@/test/next-link-mock"));

const ALPHA: PlatformMerchantRow = {
  id: "00000000-0000-4000-8000-000000000001",
  slug: "alpha-store",
  name: "Alpha Store",
  status: "active",
  createdAt: "2026-12-07T23:30:00.000Z",
  ownerEmail: "owner@alpha.test",
};
const ARABIC: PlatformMerchantRow = {
  id: "00000000-0000-4000-8000-000000000002",
  slug: "al-amal",
  name: "متجر الأمل",
  status: "suspended",
  createdAt: "2026-01-02T01:05:00.000Z",
  ownerEmail: null,
};
const CANCELLED: PlatformMerchantRow = {
  id: "00000000-0000-4000-8000-000000000003",
  slug: "gamma-shop",
  name: "<b>Gamma</b> Shop",
  status: "cancelled",
  createdAt: "2026-03-04T12:00:00.000Z",
  ownerEmail: "owner@gamma.test",
};

beforeEach(() => {
  expect.hasAssertions();
});

describe("MerchantsTable", () => {
  it("takes its accessible name from the label prop when one is given", () => {
    render(<MerchantsTable items={[ALPHA]} locale="en" t={en} label="Newest merchants" />);
    expect(screen.getByRole("table", { name: "Newest merchants" })).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: en.merchants.table.label })).toBeNull();
  });

  it("is a labelled table with the five column headers", () => {
    render(<MerchantsTable items={[ALPHA]} locale="en" t={en} />);
    const table = screen.getByRole("table", { name: en.merchants.table.label });
    expect(table).toBeInTheDocument();
    const headers = within(table)
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    expect(headers).toEqual([
      en.merchants.table.name,
      en.merchants.table.slug,
      en.merchants.table.owner,
      en.merchants.table.status,
      en.merchants.table.created,
    ]);
  });

  it('labels the owner column "Account holder (earliest staff account)", never just "owner"', () => {
    expect(en.merchants.table.owner).toBe("Account holder (earliest staff account)");
    expect(ar.merchants.table.owner).toBe("صاحب الحساب (أقدم حساب موظف)");
  });

  it("renders name, slug and owner email each inside <bdi dir=auto>", () => {
    render(<MerchantsTable items={[ALPHA]} locale="en" t={en} />);
    for (const text of ["Alpha Store", "alpha-store", "owner@alpha.test"]) {
      const bdi = screen.getByText(text).closest("bdi");
      expect(bdi, text).not.toBeNull();
      expect(bdi).toHaveAttribute("dir", "auto");
    }
  });

  it("keeps an Arabic name and an HTML-looking name as text inside <bdi>", () => {
    const { container } = render(<MerchantsTable items={[ARABIC, CANCELLED]} locale="ar" t={ar} />);
    const arabic = screen.getByText("متجر الأمل").closest("bdi");
    expect(arabic).toHaveAttribute("dir", "auto");
    const html = screen.getByText("<b>Gamma</b> Shop").closest("bdi");
    expect(html).toHaveAttribute("dir", "auto");
    expect(container.querySelector("b")).toBeNull();
  });

  it("links the name to the merchant's 360 page", () => {
    render(<MerchantsTable items={[ALPHA]} locale="en" t={en} />);
    expect(screen.getByRole("link", { name: "Alpha Store" })).toHaveAttribute(
      "href",
      `/merchants/${ALPHA.id}`,
    );
  });

  it("shows the status badge with the right colour and label", () => {
    render(<MerchantsTable items={[ALPHA, ARABIC, CANCELLED]} locale="en" t={en} />);
    expect(screen.getByText(en.merchants.status.active)).toHaveClass("bg-success-subtle");
    expect(screen.getByText(en.merchants.status.suspended)).toHaveClass("bg-warning-subtle");
    expect(screen.getByText(en.merchants.status.cancelled)).toHaveClass("bg-destructive-subtle");
  });

  it("shows the created date in UTC with the UTC suffix, not shifted by the host zone", () => {
    render(<MerchantsTable items={[ALPHA]} locale="en" t={en} />);
    const time = screen.getByText(/UTC$/);
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveTextContent("11:30 PM UTC");
    expect(time).toHaveTextContent("Dec 7, 2026");
    expect(time).toHaveAttribute("datetime", ALPHA.createdAt);
  });

  it("formats the date with the app's UTC formatter in the viewer's locale", () => {
    render(<MerchantsTable items={[ALPHA]} locale="ar" t={ar} />);
    const time = screen.getByText(/UTC$/);
    expect(time.textContent).toBe(formatUtcDateTime("ar", ALPHA.createdAt));
    expect(time.textContent).not.toBe(formatUtcDateTime("en", ALPHA.createdAt));
  });

  it("says so when a merchant has no staff account, instead of leaving a blank or a dash", () => {
    render(<MerchantsTable items={[ARABIC]} locale="en" t={en} />);
    expect(screen.getByText(en.merchants.table.noOwner)).toBeInTheDocument();
  });

  it("keeps the table frame with a message when the page has no rows", () => {
    render(<MerchantsTable items={[]} locale="en" t={en} />);
    expect(screen.getByRole("table", { name: en.merchants.table.label })).toBeInTheDocument();
    expect(screen.getAllByRole("columnheader")).toHaveLength(5);
    expect(screen.getByText(en.merchants.table.emptyPage)).toBeInTheDocument();
  });

  it("uses only logical (RTL-safe) spacing classes", () => {
    const { container } = render(<MerchantsTable items={[ALPHA, ARABIC]} locale="en" t={en} />);
    expect(container.innerHTML).not.toMatch(/(^|[\s"'])(ml|mr|pl|pr)-\d|text-(left|right)/);
  });
});
