/**
 * Digit handling for quantity inputs. Client-safe: no Node or server imports, so a "use client"
 * component and a server action share one definition (an Arabic keyboard types `٥` or `۵`, never
 * `5`, and `<input type="number">` is not a reliable way to take it).
 */

const ARABIC_INDIC_ZERO = 0x0660;
const EASTERN_ARABIC_ZERO = 0x06f0;

/**
 * Maps Arabic-Indic (U+0660–0669) and Eastern Arabic-Indic (U+06F0–06F9) digits to ASCII and trims
 * the text. Everything else is left exactly as typed, so a bad character is reported rather than
 * silently dropped.
 */
export function normalizeDigits(raw: string): string {
  return raw
    .replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => {
      const code = digit.charCodeAt(0);
      return String(
        code >= EASTERN_ARABIC_ZERO ? code - EASTERN_ARABIC_ZERO : code - ARABIC_INDIC_ZERO,
      );
    })
    .trim();
}

/**
 * A stock quantity: an unsigned whole number after digit normalization. Blank, signs, fractions,
 * letters and anything beyond a safe integer are `"invalid"`.
 */
export function parseWholeQuantity(raw: string): number | "invalid" {
  const text = normalizeDigits(raw);
  if (!/^\d+$/.test(text)) return "invalid";
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : "invalid";
}

/**
 * An "Adjust by" amount: an optional single `+` or `-`, then whole digits (Arabic-Indic and Eastern
 * Arabic-Indic digits are normalized first). Zero is allowed (a no-op the server accepts). Blank, a lone
 * sign, a doubled sign, fractions (`2.5`, `٢٫٥`), letters and anything beyond a safe integer are
 * `"invalid"`. Set to / receive keep using `parseWholeQuantity`, which refuses signs.
 */
export function parseStockDelta(raw: string): number | "invalid" {
  const text = normalizeDigits(raw);
  if (!/^[+-]?\d+$/.test(text)) return "invalid";
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : "invalid";
}

/**
 * The `pattern` of a quantity input: whole numbers in ASCII, Arabic-Indic (U+0660–0669) or Eastern
 * Arabic-Indic (U+06F0–06F9) digits, so the browser's own check never turns away `٥`. It is a hint
 * and a first check only: the server stays authoritative (`parseWholeQuantity`).
 */
export const WHOLE_QUANTITY_PATTERN = "[0-9\u0660-\u0669\u06F0-\u06F9]*";

/** The `pattern` of an Adjust by input: the same digits with an optional leading `+` or `-`. */
export const SIGNED_QUANTITY_PATTERN = "[+-]?[0-9\u0660-\u0669\u06F0-\u06F9]*";
