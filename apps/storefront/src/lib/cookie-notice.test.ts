import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as React from "react";

const fetchPublicTrackingSettings = vi.fn();
vi.mock("./runtime-api", () => ({
  fetchPublicTrackingSettings: (shopId: string) => fetchPublicTrackingSettings(shopId),
  currentShopId: async () => "shop-1",
}));
const jar = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar.values ? { name, value: jar.values[name] } : undefined),
  }),
}));
/** The real `unstable_cache` needs Next's incremental cache; here it just runs the function. */
const cacheCalls: { keyParts: readonly string[]; options: unknown }[] = [];
vi.mock("next/cache", () => ({
  unstable_cache: (fn: () => Promise<unknown>, keyParts: readonly string[], options: unknown) => {
    cacheCalls.push({ keyParts, options });
    return fn;
  },
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof React>()),
  cache: <T>(fn: T): T => fn,
}));

const { getCookieNoticeEnabled, shouldShowCookieNotice, trackingSettingsTag } =
  await import("./cookie-notice");

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  cacheCalls.length = 0;
  jar.values = {};
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => logged.mockRestore());

describe("getCookieNoticeEnabled (cookie notice switch)", () => {
  it("returns what the read says, through a 60 s per-shop cache tagged for the shop", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue({ cookieNoticeEnabled: true });
    expect(await getCookieNoticeEnabled()).toBe(true);
    fetchPublicTrackingSettings.mockResolvedValue({ cookieNoticeEnabled: false });
    expect(await getCookieNoticeEnabled()).toBe(false);
    expect(fetchPublicTrackingSettings).toHaveBeenCalledWith("shop-1");
    expect(cacheCalls[0]).toEqual({
      keyParts: ["tracking-settings", "shop-1", "notice"],
      options: { tags: [trackingSettingsTag("shop-1")], revalidate: 60 },
    });
    expect(trackingSettingsTag("shop-1")).toBe("tracking-settings:shop-1");
    expect(logged).not.toHaveBeenCalled();
  });

  it("hides the notice when the read fails: a failure never blocks shopping", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue(null);
    expect(await getCookieNoticeEnabled()).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("hides the notice when the read throws", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockRejectedValue(new Error("boom"));
    expect(await getCookieNoticeEnabled()).toBe(false);
    expect(logged).toHaveBeenCalledTimes(1);
  });
});

describe("shouldShowCookieNotice", () => {
  it("shows when the switch is on and this browser has no _mb_notice cookie", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue({ cookieNoticeEnabled: true });
    expect(await shouldShowCookieNotice()).toBe(true);
    jar.values = { _mb_id: "someone" };
    expect(await shouldShowCookieNotice()).toBe(true);
  });

  it("hides when the cookie says OK was pressed, without even reading the setting", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue({ cookieNoticeEnabled: true });
    jar.values = { _mb_notice: "1" };
    expect(await shouldShowCookieNotice()).toBe(false);
    expect(fetchPublicTrackingSettings).not.toHaveBeenCalled();
  });

  it("hides when the merchant switched the notice off, whatever the cookie says", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue({ cookieNoticeEnabled: false });
    expect(await shouldShowCookieNotice()).toBe(false);
  });

  it("hides when the setting cannot be read", async () => {
    expect.hasAssertions();
    fetchPublicTrackingSettings.mockResolvedValue(null);
    expect(await shouldShowCookieNotice()).toBe(false);
  });
});
