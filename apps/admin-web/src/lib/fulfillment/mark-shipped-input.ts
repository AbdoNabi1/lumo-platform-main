/**
 * The "Mark as shipped" hand-off's optional facts (wave 3b-1b), validated the same way on both sides of
 * the wire: the dialog checks them before it dispatches (per-field message and focus), the server action
 * checks them again before it calls the API, and the API checks them a third time
 * (`services/fulfillment/src/domain/value-objects/manual-dispatch.ts`: trim, empty → absent, carrier ≤ 100,
 * number ≤ 100, link ≤ 500 and http/https only).
 *
 * Pure data and functions — no `next/headers`, no `lib/api/*` — so a Client Component may take these VALUES.
 */

export type MarkShippedField = "carrierName" | "trackingNumber" | "trackingUrl";

/** The order the fields appear in the dialog; the first invalid one takes focus. */
export const MARK_SHIPPED_FIELD_ORDER: readonly MarkShippedField[] = [
  "carrierName",
  "trackingNumber",
  "trackingUrl",
];

/** Maximum characters per field after trimming — identical to the API's limits. */
export const MARK_SHIPPED_LIMITS: Readonly<Record<MarkShippedField, number>> = {
  carrierName: 100,
  trackingNumber: 100,
  trackingUrl: 500,
};

export type MarkShippedFieldProblem = "tooLong" | "notHttpUrl";

export interface MarkShippedInput {
  readonly carrierName?: string;
  readonly trackingNumber?: string;
  readonly trackingUrl?: string;
}

export type MarkShippedValidation =
  | { readonly ok: true; readonly value: MarkShippedInput }
  | {
      readonly ok: false;
      readonly errors: Readonly<Partial<Record<MarkShippedField, MarkShippedFieldProblem>>>;
    };

/** True for an absolute `http:` / `https:` link with a host — the only links the app prints or follows. */
export function isHttpUrl(value: string): boolean {
  if (/\s/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Trims each field, drops the empty ones (every field is optional) and refuses an over-long value or a link
 * that is not http/https. Length is judged first, so an over-long unsafe link reports `tooLong`.
 */
export function validateMarkShippedInput(raw: {
  readonly carrierName: string;
  readonly trackingNumber: string;
  readonly trackingUrl: string;
}): MarkShippedValidation {
  const value: { -readonly [K in MarkShippedField]?: string } = {};
  const errors: { -readonly [K in MarkShippedField]?: MarkShippedFieldProblem } = {};

  for (const field of MARK_SHIPPED_FIELD_ORDER) {
    const trimmed = raw[field].trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length > MARK_SHIPPED_LIMITS[field]) {
      errors[field] = "tooLong";
    } else if (field === "trackingUrl" && !isHttpUrl(trimmed)) {
      errors[field] = "notHttpUrl";
    } else {
      value[field] = trimmed;
    }
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, value };
}
