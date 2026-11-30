/**
 * One platform-aware reading of a vendor's HTTP answer (review finding B6).
 *
 * The production adapter and the "send a test event" sender both go through `HttpJsonAdapter`, and
 * `HttpJsonAdapter` asks THIS function whether a response means "accepted", "rejected for good" or
 * "rejected, try again". Before it existed, the production path called every 2xx a delivery while the
 * test sender alone looked inside a TikTok 200 for a nonzero `code` — so a response the test button
 * called rejected was live traffic's success, with no retry and no dead letter.
 *
 * The platform comes from the destination (`DeliveryRequest.platform`); GA4's debug endpoint is
 * recognised by its own path, because that endpoint answers 200 with a list of validation messages
 * instead of a status. A platform with no special answer shape is judged by HTTP status alone.
 *
 * The `reason` text is built from fixed words and the numeric vendor code only: no vendor string, and so
 * no credential a vendor might echo, can reach a record, a dead letter or a log through it.
 */

/**
 * HTTP status codes worth retrying. 429 and 5xx are transient; 4xx (bad payload, revoked token,
 * unknown pixel) will fail identically forever, so retrying them only burns rate limit and delays
 * the dead-letter a human must act on.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export interface VendorResponseInput {
  /** The destination's vendor family (`tiktok`, `ga4`, …); absent ⇒ HTTP status alone decides. */
  readonly platform?: string | undefined;
  /** The endpoint called: only its path is read, to recognise GA4's debug endpoint. */
  readonly url: string;
  readonly status: number;
  readonly body?: Readonly<Record<string, unknown>> | undefined;
}

export type VendorVerdict =
  | { readonly kind: "accepted" }
  | { readonly kind: "rejected"; readonly retryable: boolean; readonly reason: string };

/**
 * TikTok Events API answers HTTP 200 with its own `code` (0 = accepted). Codes that mean "later may
 * work": 40100 (too many requests) and the 5xxxx server family. Every other nonzero code is a
 * validation or authorization refusal that will fail identically on a resend.
 */
const TIKTOK_RATE_LIMIT_CODE = 40100;
const TIKTOK_SERVER_ERROR_FLOOR = 50000;

function isGa4DebugEndpoint(url: string): boolean {
  return url.includes("/debug/mp/collect");
}

function numericCode(body: VendorResponseInput["body"]): number | null {
  const code = body?.["code"];
  return typeof code === "number" && Number.isFinite(code) ? Math.trunc(code) : null;
}

export function classifyVendorResponse(input: VendorResponseInput): VendorVerdict {
  const { status } = input;
  if (status < 200 || status >= 300) {
    return {
      kind: "rejected",
      retryable: isRetryableStatus(status),
      reason: `vendor responded ${String(status)}`,
    };
  }

  if (input.platform === "tiktok") {
    const code = numericCode(input.body);
    if (code !== null && code !== 0) {
      return {
        kind: "rejected",
        retryable: code === TIKTOK_RATE_LIMIT_CODE || code >= TIKTOK_SERVER_ERROR_FLOOR,
        reason: `vendor rejected the event (code ${String(code)})`,
      };
    }
  }

  if (input.platform === "ga4" && isGa4DebugEndpoint(input.url)) {
    const messages = input.body?.["validationMessages"];
    if (Array.isArray(messages) && messages.length > 0) {
      return { kind: "rejected", retryable: false, reason: "vendor reported validation messages" };
    }
  }

  return { kind: "accepted" };
}
