import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackingSettingsDto, TrackingSettingsFormState } from "@/lib/tracking-settings-model";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const api = vi.hoisted(() => ({ saveTrackingSettings: vi.fn() }));
const revalidatePath = vi.hoisted(() => vi.fn());
const locale = vi.hoisted(() => ({ value: undefined as string | undefined }));

vi.mock("@/lib/api/tracking-settings", () => ({ saveTrackingSettings: api.saveTrackingSettings }));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: () => (locale.value === undefined ? undefined : { value: locale.value }),
    }),
}));

const { saveCustomerPrivacyAction } = await import("./actions");

const idle: TrackingSettingsFormState = { status: "idle" };

function settings(overrides: Partial<TrackingSettingsDto> = {}): TrackingSettingsDto {
  return {
    consentPolicy: "notice_only",
    cookieNoticeEnabled: false,
    version: 1,
    updatedAt: "2026-11-28T10:00:00.000Z",
    ...overrides,
  };
}

function form(entries: Record<string, string | undefined>): FormData {
  const formData = new FormData();
  const fields: Record<string, string | undefined> = {
    expectedVersion: "0",
    consentPolicy: "notice_only",
    cookieNoticeEnabled: "on",
    ...entries,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) formData.append(key, value);
  }
  return formData;
}

beforeEach(() => {
  api.saveTrackingSettings.mockReset().mockResolvedValue({ outcome: "ok", data: settings() });
  revalidatePath.mockReset();
  locale.value = undefined;
});

describe("saveCustomerPrivacyAction", () => {
  it("saves the switch with the loaded version and the policy as loaded, then refreshes the page", async () => {
    expect.hasAssertions();
    const result = await saveCustomerPrivacyAction(idle, form({ cookieNoticeEnabled: undefined }));

    expect(result).toEqual({ status: "success", settings: settings() });
    expect(api.saveTrackingSettings).toHaveBeenCalledTimes(1);
    const [input, key] = api.saveTrackingSettings.mock.calls[0] as [
      Record<string, unknown>,
      string,
    ];
    expect(input).toEqual({
      consentPolicy: "notice_only",
      cookieNoticeEnabled: false,
      expectedVersion: 0,
    });
    expect(key).toEqual(expect.any(String));
    expect(revalidatePath).toHaveBeenCalledWith("/settings/customer-privacy");
  });

  it("sends true when the switch is on, and keeps an opt_in policy the page loaded", async () => {
    expect.hasAssertions();
    await saveCustomerPrivacyAction(idle, form({ consentPolicy: "opt_in", expectedVersion: "4" }));
    expect(api.saveTrackingSettings.mock.calls[0]?.[0]).toEqual({
      consentPolicy: "opt_in",
      cookieNoticeEnabled: true,
      expectedVersion: 4,
    });
  });

  it("refuses a malformed version or policy before any request, and refreshes nothing", async () => {
    expect.hasAssertions();
    for (const bad of [
      { expectedVersion: undefined },
      { expectedVersion: "-1" },
      { expectedVersion: "x" },
      { consentPolicy: undefined },
      { consentPolicy: "anything" },
    ]) {
      const result = await saveCustomerPrivacyAction(idle, form(bad));
      expect(result, JSON.stringify(bad)).toEqual({
        status: "error",
        message: en.formErrors.invalid,
      });
    }
    expect(api.saveTrackingSettings).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("a 409 says it was changed by someone else, and the page is refreshed anyway", async () => {
    expect.hasAssertions();
    api.saveTrackingSettings.mockResolvedValue({ outcome: "conflict", message: "stale" });
    const result = await saveCustomerPrivacyAction(idle, form({}));

    expect(result).toEqual({
      status: "error",
      message: en.customerPrivacySettings.conflict,
      conflict: true,
    });
    expect(en.customerPrivacySettings.conflict).toMatch(/changed by someone else/i);
    expect(en.customerPrivacySettings.conflict).toMatch(/reload/i);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["unauthorized", en.formErrors.unauthorized],
    ["forbidden", en.formErrors.forbidden],
    ["not_found", en.formErrors.notFound],
    ["invalid", en.formErrors.invalid],
    ["error", en.formErrors.unexpected],
  ])(
    "a %s answer shows the plain message and the page is still refreshed",
    async (outcome, message) => {
      expect.hasAssertions();
      api.saveTrackingSettings.mockResolvedValue({ outcome, message: "api text", fields: [] });
      const result = await saveCustomerPrivacyAction(idle, form({}));

      expect(result).toEqual({ status: "error", message });
      expect(revalidatePath).toHaveBeenCalledWith("/settings/customer-privacy");
    },
  );

  it("answers in the page's language", async () => {
    expect.hasAssertions();
    locale.value = "ar";
    api.saveTrackingSettings.mockResolvedValue({ outcome: "conflict", message: "stale" });
    const result = await saveCustomerPrivacyAction(idle, form({}));
    expect(result).toEqual({
      status: "error",
      message: ar.customerPrivacySettings.conflict,
      conflict: true,
    });
  });
});
