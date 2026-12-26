/** Minor-unit exponent of an ISO-4217 currency (EGP 2, JPY 0, KWD 3), from the runtime's Intl data. */
export function currencyExponent(currency: string): number {
  try {
    return (
      new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

const ARABIC_INDIC = "٠١٢٣٤٥٦٧٨٩";

/** Arabic-Indic digits to ASCII, the Arabic decimal separator to ".", grouping marks dropped. */
export function normalizeDigits(text: string): string {
  let out = "";
  for (const char of text) {
    const index = ARABIC_INDIC.indexOf(char);
    if (index >= 0) out += String(index);
    else if (char === "٫") out += ".";
    else if (char === "٬" || char === "," || char === " ") continue;
    else out += char;
  }
  return out;
}

const DIGIT = "[0-9٠-٩۰-۹]";
const SEPARATOR = /[,٬ ]/;
const GROUPED = new RegExp(`^(?![0٠۰])${DIGIT}{1,3}(?:[,٬ ]${DIGIT}{3})+(?:[.٫]${DIGIT}+)?$`);

/** One group and nothing else ("1,250"): where three decimals are normal it may mean 1.250. */
const LONE_GROUP = new RegExp(`^${DIGIT}{1,3}[,٬ ]${DIGIT}{3}$`);

/**
 * A typed amount as plain ASCII ("1250.75"), Persian digits read like Arabic ones. `null` when a
 * comma or a space does not group thousands: "10,50" read as grouping would be a hundred times what
 * was typed, so it is refused and typed again, never guessed to be a decimal comma. `decimals` is
 * how many the value takes: from three on, a single group is ambiguous and refused too.
 */
export function plainAmount(typed: string, decimals = 0): string | null {
  const text = typed.trim();
  if (SEPARATOR.test(text) && !GROUPED.test(text)) return null;
  if (decimals >= 3 && LONE_GROUP.test(text)) return null;
  return normalizeDigits(text).replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
}

function minorFrom(text: string, exponent: number): number | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(plainAmount(text, exponent) ?? "");
  if (match === null) return null;
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  if (fraction.length > exponent) return null;
  const minor = Number(whole + fraction.padEnd(exponent, "0"));
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * A typed amount ("150", "150.5", "1,250.75", "١٥٠٫٥") to minor units, by string arithmetic —
 * never `Number(text) * 100`, which turns 0.29 into 28.999…. `null` when the text is not a
 * non-negative amount with at most the currency's number of decimals.
 */
export function toMinorUnits(text: string, currency: string): number | null {
  return minorFrom(text, currencyExponent(currency));
}

/** For a field where minor units are typed directly: a whole number, grouped the same way. */
export function toWholeMinorUnits(text: string): number | null {
  return minorFrom(text, 0);
}

/** The same reading for a count or a weight in grams. */
export const toWholeNumber = toWholeMinorUnits;

/** `toWholeNumber` for a field that accepts, or has to name, a negative ("-5"). */
export function toSignedWholeNumber(text: string): number | null {
  const typed = text.trim();
  if (!typed.startsWith("-")) return toWholeNumber(typed);
  const rest = typed.slice(1);
  const value = rest === rest.trim() ? toWholeNumber(rest) : null;
  return value === null ? null : -value;
}

/**
 * A plain decimal for a percentage ("12.5", "١٢٫٥"), read as a whole text: no sign, exponent, "0x"
 * or "Infinity", all of which `Number` alone would take.
 */
export function toDecimal(text: string): number | null {
  const plain = plainAmount(text) ?? "";
  if (!/^\d+(?:\.\d+)?$/.test(plain)) return null;
  const value = Number(plain);
  return Number.isFinite(value) ? value : null;
}

/** Minor units to the plain text an input shows ("150.50"); no grouping, always `exponent` decimals. */
export function fromMinorUnits(minor: number, currency: string): string {
  const exponent = currencyExponent(currency);
  if (exponent === 0) return String(minor);
  const digits = String(minor).padStart(exponent + 1, "0");
  return `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
}
