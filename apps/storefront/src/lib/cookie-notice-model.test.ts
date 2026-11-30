import { describe, expect, it } from "vitest";
import {
  hasNoticeCookie,
  NOTICE_COOKIE,
  NOTICE_MAX_AGE_SECONDS,
  noticeCookieAssignment,
  parsePublicTrackingSettings,
} from "./cookie-notice-model";

describe("the cookie notice cookie", () => {
  it("is _mb_notice=1 for 400 days on path / with SameSite=Lax", () => {
    expect.hasAssertions();
    expect(NOTICE_COOKIE).toBe("_mb_notice");
    expect(NOTICE_MAX_AGE_SECONDS).toBe(34_560_000);
    expect(noticeCookieAssignment(false)).toBe(
      "_mb_notice=1; Max-Age=34560000; Path=/; SameSite=Lax",
    );
  });

  it("adds Secure only when asked (production)", () => {
    expect.hasAssertions();
    expect(noticeCookieAssignment(true)).toBe(
      "_mb_notice=1; Max-Age=34560000; Path=/; SameSite=Lax; Secure",
    );
    expect(noticeCookieAssignment(false)).not.toContain("Secure");
  });

  it("is never HttpOnly (the button sets it from the browser) and sets no Domain", () => {
    expect.hasAssertions();
    expect(noticeCookieAssignment(true)).not.toMatch(/HttpOnly|Domain/i);
  });

  it("is found among other cookies and nowhere else", () => {
    expect.hasAssertions();
    expect(hasNoticeCookie("_mb_notice=1")).toBe(true);
    expect(hasNoticeCookie("a=b; _mb_notice=1; _mb_id=x")).toBe(true);
    expect(hasNoticeCookie("")).toBe(false);
    expect(hasNoticeCookie("_mb_notice=0")).toBe(false);
    expect(hasNoticeCookie("x_mb_notice=1")).toBe(false);
    expect(hasNoticeCookie("a=_mb_notice=1")).toBe(false);
  });
});

describe("parsePublicTrackingSettings", () => {
  it("accepts exactly { cookieNoticeEnabled: boolean }", () => {
    expect.hasAssertions();
    expect(parsePublicTrackingSettings({ cookieNoticeEnabled: true })).toEqual({
      cookieNoticeEnabled: true,
    });
    expect(parsePublicTrackingSettings({ cookieNoticeEnabled: false })).toEqual({
      cookieNoticeEnabled: false,
    });
  });

  it.each([
    null,
    undefined,
    "true",
    [],
    {},
    { cookieNoticeEnabled: "true" },
    { cookieNoticeEnabled: 1 },
    { cookieNoticeEnabled: true, consentPolicy: "notice_only" },
    { enabled: true },
  ])("refuses %j", (body) => {
    expect.hasAssertions();
    expect(parsePublicTrackingSettings(body)).toBeNull();
  });
});
