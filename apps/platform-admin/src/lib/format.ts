import type { Locale } from "./i18n";

/** Locale digits and separators ("12,345" / "١٢٬٣٤٥"). Same as admin-web `format.ts:35-37`. */
export function formatNumber(locale: Locale, value: number): string {
  return new Intl.NumberFormat(locale).format(value);
}

/**
 * "Dec 7, 2026" in UTC. An unparseable `iso` is returned unchanged (never throws).
 *
 * PA-1 renders every timestamp in UTC (with the suffix on date-times) so the server render and the
 * browser's hydration agree whatever time zone each runs in.
 */
export function formatUtcDate(locale: Locale, iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(date);
}

/**
 * "Dec 7, 2026, 3:45 PM UTC": the medium date and short time in UTC, then a literal " UTC". An
 * unparseable `iso` is returned unchanged (never throws).
 */
export function formatUtcDateTime(locale: Locale, iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const formatted = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  }).format(date);
  return `${formatted} UTC`;
}
