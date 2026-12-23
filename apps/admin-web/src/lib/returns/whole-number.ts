/**
 * A positive whole number as the returns actions accept one, at most fifteen digits; else `null`. A form holds what it
 * is about to confirm to the same limit. Client-safe.
 */
export function wholeNumber(value: string): number | null {
  const parsed = /^\d{1,15}$/.test(value) ? Number(value) : 0;
  return parsed > 0 ? parsed : null;
}
