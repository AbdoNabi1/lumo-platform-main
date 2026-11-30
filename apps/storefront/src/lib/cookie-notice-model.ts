/**
 * Tracking P2-D12: the storefront cookie notice. Pure data and string work, safe to import from a
 * client component (no `next/*`, no server env). The notice only informs: it has one OK button, it
 * gates nothing, and the cookie below only records that this browser pressed it.
 */

/** The cookie that remembers the OK. Readable by script on purpose (the button sets it in the browser). */
export const NOTICE_COOKIE = "_mb_notice";

/** 400 days, the longest a browser keeps a cookie (same as `_mb_id`). */
export const NOTICE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

/** `GET /public/tracking/settings`: the one thing the storefront may learn about tracking settings. */
export interface PublicTrackingSettings {
  readonly cookieNoticeEnabled: boolean;
}

/** Exactly `{ cookieNoticeEnabled: boolean }`; anything else (extra keys, other types) is not the contract. */
export function parsePublicTrackingSettings(value: unknown): PublicTrackingSettings | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "cookieNoticeEnabled") return null;
  const enabled = record["cookieNoticeEnabled"];
  return typeof enabled === "boolean" ? { cookieNoticeEnabled: enabled } : null;
}

/** The `document.cookie` assignment that records the OK: 400 days, `SameSite=Lax`, path `/`, `Secure` in production. */
export function noticeCookieAssignment(secure: boolean): string {
  return `${NOTICE_COOKIE}=1; Max-Age=${NOTICE_MAX_AGE_SECONDS}; Path=/; SameSite=Lax${
    secure ? "; Secure" : ""
  }`;
}

/** True when a `Cookie` header / `document.cookie` string carries `_mb_notice=1`. */
export function hasNoticeCookie(cookieString: string): boolean {
  return cookieString.split(";").some((part) => part.trim() === `${NOTICE_COOKIE}=1`);
}
