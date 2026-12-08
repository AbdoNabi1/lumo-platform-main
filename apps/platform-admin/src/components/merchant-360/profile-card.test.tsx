import { render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { merchant360, MERCHANT_ID, OWNER_EMAIL } from "@/test/merchant-360-fixture";
import { ProfileCard } from "./profile-card";

beforeEach(() => {
  expect.hasAssertions();
});

const { profile } = merchant360();

describe("ProfileCard", () => {
  it("shows name, slug, id and owner email each inside <bdi dir=auto>", () => {
    render(<ProfileCard profile={profile} owner={{ email: OWNER_EMAIL }} locale="en" t={en} />);
    for (const text of [profile.name, profile.slug, MERCHANT_ID, OWNER_EMAIL]) {
      expect(screen.getByText(text).closest("bdi"), text).toHaveAttribute("dir", "auto");
    }
  });

  it("wraps an Arabic name so it keeps its own direction inside an English card", () => {
    render(
      <ProfileCard profile={{ ...profile, name: "متجر الأمل" }} owner={null} locale="en" t={en} />,
    );
    expect(screen.getByText("متجر الأمل").closest("bdi")).toHaveAttribute("dir", "auto");
  });

  it("labels the owner an account holder (earliest staff account), never just 'owner'", () => {
    render(<ProfileCard profile={profile} owner={{ email: OWNER_EMAIL }} locale="en" t={en} />);
    expect(screen.getByText("Account holder (earliest staff account)")).toBeVisible();
    expect(screen.queryByText(/^owner$/i)).toBeNull();
  });

  it("says there is no staff account when the owner is null, and shows no email", () => {
    const { container } = render(<ProfileCard profile={profile} owner={null} locale="en" t={en} />);
    expect(container).toHaveTextContent(en.merchant360.profile.noOwner);
    expect(container.textContent).not.toContain("@");
  });

  it("shows the status as a badge with the translated word", () => {
    render(
      <ProfileCard profile={{ ...profile, status: "suspended" }} owner={null} locale="en" t={en} />,
    );
    expect(screen.getByText(en.merchants.status.suspended)).toHaveClass("bg-warning-subtle");
  });

  it("shows the created date in UTC with the UTC suffix", () => {
    render(<ProfileCard profile={profile} owner={null} locale="en" t={en} />);
    const time = screen.getByText(/UTC$/);
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("datetime", profile.createdAt);
    expect(time).toHaveTextContent("Oct 16, 2026, 12:00 AM UTC");
  });

  it("renders the Arabic labels", () => {
    render(<ProfileCard profile={profile} owner={{ email: OWNER_EMAIL }} locale="ar" t={ar} />);
    const card = screen.getByRole("region", { name: ar.merchant360.profile.title });
    expect(within(card).getByText(ar.merchant360.profile.owner)).toBeVisible();
    expect(within(card).getByText(ar.merchants.status.active)).toBeVisible();
  });

  it("shows no email other than the account holder's", () => {
    const { container } = render(
      <ProfileCard profile={profile} owner={{ email: OWNER_EMAIL }} locale="en" t={en} />,
    );
    const emails = [...container.querySelectorAll("bdi")]
      .map((element) => element.textContent ?? "")
      .filter((text) => text.includes("@"));
    expect(emails).toEqual([OWNER_EMAIL]);
    expect((container.textContent ?? "").split("@")).toHaveLength(2);
  });
});
