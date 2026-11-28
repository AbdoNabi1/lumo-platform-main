import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type * as SessionModule from "@/lib/auth/session";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const mocks = vi.hoisted(() => ({
  fetchTrackingSettings: vi.fn(),
  readSession: vi.fn(),
  form: vi.fn(),
  locale: "en",
}));
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: () => (mocks.locale === "en" ? undefined : { value: mocks.locale }),
    }),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => ({ name: "Staff" }) }));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof SessionModule>()),
  readSession: mocks.readSession,
}));
vi.mock("@/lib/api/tracking-settings", () => ({
  fetchTrackingSettings: mocks.fetchTrackingSettings,
}));
vi.mock("@/components/app-shell", () => ({
  AppShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/components/settings/customer-privacy-form", () => ({
  CustomerPrivacyForm: (props: unknown) => {
    mocks.form(props);
    return <p>the form</p>;
  },
}));
const { default: Page } = await import("./page");

const SETTINGS = {
  consentPolicy: "notice_only",
  cookieNoticeEnabled: true,
  version: 0,
  updatedAt: null,
};

beforeEach(() => {
  cleanup();
  mocks.locale = "en";
  mocks.form.mockReset();
  mocks.readSession.mockReset().mockResolvedValue({ roles: ["admin"], token: "t" });
  mocks.fetchTrackingSettings.mockReset().mockResolvedValue({ outcome: "ok", settings: SETTINGS });
});

describe("/settings/customer-privacy page", () => {
  it("renders the title inside the settings frame with its own entry current, and hands the form what it read", async () => {
    expect.hasAssertions();
    render(await Page());

    expect(
      screen.getByRole("heading", { level: 1, name: en.customerPrivacySettings.title }),
    ).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: en.settingsNav.label })).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("link")
        .filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.getAttribute("href")),
    ).toEqual(["/settings/customer-privacy"]);
    expect(mocks.form).toHaveBeenCalledWith(
      expect.objectContaining({ settings: SETTINGS, canEdit: true }),
    );
  });

  it("is not the coming-soon page any more", async () => {
    expect.hasAssertions();
    render(await Page());
    expect(screen.queryByText(en.settingsNav.comingSoon)).toBeNull();
  });

  it("opens the form read-only for a signed-in user who may not change settings", async () => {
    expect.hasAssertions();
    for (const roles of [["operator"], ["viewer"], []]) {
      mocks.readSession.mockResolvedValue({ roles, token: "t" });
      render(await Page());
      expect(mocks.form, roles.join()).toHaveBeenLastCalledWith(
        expect.objectContaining({ canEdit: false }),
      );
      cleanup();
    }
    mocks.readSession.mockResolvedValue(null);
    render(await Page());
    expect(mocks.form).toHaveBeenLastCalledWith(expect.objectContaining({ canEdit: false }));
  });

  it("says so when the settings cannot be read, without showing the form", async () => {
    expect.hasAssertions();
    mocks.fetchTrackingSettings.mockResolvedValue({ outcome: "error", message: "boom" });
    render(await Page());

    expect(screen.getByText(en.customerPrivacySettings.loadError)).toBeInTheDocument();
    expect(mocks.form).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("boom");
  });

  it("shows the permission note, not the form, when the read is refused", async () => {
    expect.hasAssertions();
    mocks.fetchTrackingSettings.mockResolvedValue({ outcome: "unauthorized" });
    render(await Page());

    expect(screen.getByText(en.customerPrivacySettings.unauthorized)).toBeInTheDocument();
    expect(mocks.form).not.toHaveBeenCalled();
  });

  it("reads in Arabic when the admin does", async () => {
    expect.hasAssertions();
    mocks.locale = "ar";
    render(await Page());

    expect(
      screen.getByRole("heading", { level: 1, name: ar.customerPrivacySettings.title }),
    ).toBeInTheDocument();
  });
});
