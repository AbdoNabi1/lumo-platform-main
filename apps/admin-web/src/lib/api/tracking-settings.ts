import {
  isConsentPolicy,
  type ConsentPolicy,
  type TrackingSettingsDto,
} from "@/lib/tracking-settings-model";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";

/**
 * Tracking P2-D1/D12 - Settings > Customer privacy. Server-only calls to the committed routes
 * (`apps/admin/src/http/tracking-settings-routes.ts`). Client components take the shapes from
 * `lib/tracking-settings-model.ts` (pure data), never from here.
 */
export type { ConsentPolicy, TrackingSettingsDto };

function isTrackingSettingsDto(value: unknown): value is TrackingSettingsDto {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    isConsentPolicy(record["consentPolicy"]) &&
    typeof record["cookieNoticeEnabled"] === "boolean" &&
    typeof record["version"] === "number" &&
    Number.isInteger(record["version"]) &&
    record["version"] >= 0 &&
    (record["updatedAt"] === null || typeof record["updatedAt"] === "string")
  );
}

export type FetchTrackingSettingsResult =
  | { readonly outcome: "ok"; readonly settings: TrackingSettingsDto }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "error"; readonly message: string };

/** `GET /tracking/settings`: the store's settings (the defaults at `version: 0` while it never saved). */
export async function fetchTrackingSettings(): Promise<FetchTrackingSettingsResult> {
  const result = await getAdminApi("/api/v1/tracking/settings", isTrackingSettingsDto);
  if (result.outcome === "ok") return { outcome: "ok", settings: result.data };
  if (result.outcome === "error") return { outcome: "error", message: result.message };
  return result;
}

export interface SaveTrackingSettingsInput {
  readonly consentPolicy: ConsentPolicy;
  readonly cookieNoticeEnabled: boolean;
  /** The version the page loaded; 0 while the store has never saved. */
  readonly expectedVersion: number;
}

/**
 * `PUT /tracking/settings`: saves the settings whole. The route's body is strict, so exactly these three
 * fields are sent. A stale `expectedVersion` is a 409, never an overwrite.
 */
export function saveTrackingSettings(
  input: SaveTrackingSettingsInput,
  idempotencyKey: string,
): Promise<MutationResult<TrackingSettingsDto>> {
  return mutateAdminApi(
    "/api/v1/tracking/settings",
    {
      method: "PUT",
      body: {
        consentPolicy: input.consentPolicy,
        cookieNoticeEnabled: input.cookieNoticeEnabled,
        expectedVersion: input.expectedVersion,
      },
      idempotencyKey,
    },
    isTrackingSettingsDto,
  );
}
