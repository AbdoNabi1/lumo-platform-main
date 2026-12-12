import { ValidationError } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { TrackingNumber } from "./fulfillment-refs";

export const MANUAL_CARRIER_NAME_MAX = 100;
export const MANUAL_TRACKING_NUMBER_MAX = 100;
export const MANUAL_TRACKING_URL_MAX = 500;

/** What the merchant typed when handing the parcel over by hand — every field optional merchant text. */
export interface ManualDispatchInput {
  readonly carrierName?: string | undefined;
  readonly trackingNumber?: string | undefined;
  readonly trackingUrl?: string | undefined;
}

/** The validated, trimmed hand-off facts. A key is present only when the merchant gave a value. */
export interface ManualDispatchMeta {
  readonly carrierName?: string;
  readonly trackingNumber?: TrackingNumber;
  readonly trackingUrl?: string;
}

function trimmed(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  return text === "" ? undefined : text;
}

/**
 * Validates a manual hand-off's optional text BEFORE any read or write: each value is trimmed (empty ⇒
 * absent), `carrierName` ≤ 100, `trackingNumber` ≤ 100, `trackingUrl` ≤ 500 and an absolute `http:` /
 * `https:` URL (`javascript:`, `data:` and the like are field errors). Nothing is ever generated.
 */
export function validateManualDispatch(
  input: ManualDispatchInput,
): Result<ManualDispatchMeta, ValidationError> {
  const carrierName = trimmed(input.carrierName);
  const trackingNumber = trimmed(input.trackingNumber);
  const trackingUrl = trimmed(input.trackingUrl);
  const issues: { field: string; message: string }[] = [];

  if (carrierName !== undefined && carrierName.length > MANUAL_CARRIER_NAME_MAX) {
    issues.push({
      field: "carrierName",
      message: `must be at most ${MANUAL_CARRIER_NAME_MAX} characters`,
    });
  }
  if (trackingNumber !== undefined && trackingNumber.length > MANUAL_TRACKING_NUMBER_MAX) {
    issues.push({
      field: "trackingNumber",
      message: `must be at most ${MANUAL_TRACKING_NUMBER_MAX} characters`,
    });
  }
  if (trackingUrl !== undefined) {
    if (trackingUrl.length > MANUAL_TRACKING_URL_MAX) {
      issues.push({
        field: "trackingUrl",
        message: `must be at most ${MANUAL_TRACKING_URL_MAX} characters`,
      });
    } else if (!isHttpUrl(trackingUrl)) {
      issues.push({ field: "trackingUrl", message: "must be an http or https link" });
    }
  }
  if (issues.length > 0) return err(new ValidationError("Invalid shipment details", issues));

  let tracking: TrackingNumber | undefined;
  if (trackingNumber !== undefined) {
    const created = TrackingNumber.create(trackingNumber);
    if (!created.ok) return err(created.error);
    tracking = created.value;
  }
  return ok({
    ...(carrierName === undefined ? {} : { carrierName }),
    ...(tracking === undefined ? {} : { trackingNumber: tracking }),
    ...(trackingUrl === undefined ? {} : { trackingUrl }),
  });
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
