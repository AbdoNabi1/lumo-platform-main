/**
 * Tracking P2-D1/D12 - the vocabulary of Settings > Customer privacy, shared by the server action and
 * the client form. Pure data: it never imports the API client, so a "use client" component may take
 * values from it (see `lib/client-boundary.test.ts`). Browser-safe copy of the committed route's shapes
 * (`apps/admin/src/http/tracking-settings-routes.ts`); admin-web never imports backend code.
 */

export const CONSENT_POLICIES = ["notice_only", "opt_in"] as const;
export type ConsentPolicy = (typeof CONSENT_POLICIES)[number];

export function isConsentPolicy(value: unknown): value is ConsentPolicy {
  return typeof value === "string" && (CONSENT_POLICIES as readonly string[]).includes(value);
}

/** `GET /tracking/settings` and what a save answers with. */
export interface TrackingSettingsDto {
  readonly consentPolicy: ConsentPolicy;
  readonly cookieNoticeEnabled: boolean;
  /** The version a save must send back; 0 while the store has never saved (the defaults apply). */
  readonly version: number;
  readonly updatedAt: string | null;
}

/** A save's outcome. */
export type TrackingSettingsFormState =
  | { readonly status: "idle" }
  | { readonly status: "success"; readonly settings: TrackingSettingsDto }
  | { readonly status: "error"; readonly message: string; readonly conflict?: boolean };

/** The version the form loaded, as a hidden field: digits only, 0 meaning "no row yet". */
export function readExpectedVersion(raw: FormDataEntryValue | null): number | undefined {
  return typeof raw === "string" && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
}
