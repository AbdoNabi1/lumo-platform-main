import {
  RefundRefusedError,
  type PaymentIntentRequest,
  type PaymentProvider,
  type ProviderIntent,
  type RefundOutcome,
  type RefundOutcomeQuery,
  type RefundOutcomeReader,
  type RefundRequestContext,
} from "@platform/contracts";
import type { Logger } from "@platform/utils";
import { verifyStripeSignature } from "./webhook-signature";

/** Minimal fetch shape — injectable so tests run without a real network call (same convention as `@platform/auth`'s `HttpFetch`). */
export type HttpFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

export interface StripePaymentProviderOptions {
  /** Stripe secret key (`sk_test_...` / `sk_live_...`). Never logged, never persisted. */
  readonly secretKey: string;
  /** Webhook signing secret (`whsec_...`) from the Stripe Dashboard/CLI for this endpoint. */
  readonly webhookSecret: string;
  readonly fetch: HttpFetch;
  readonly logger: Logger;
  /** Override for sandbox/testing; defaults to Stripe's production API. */
  readonly apiBase?: string;
  /** Pinned Stripe API version — an account default drifting under us would be a silent contract change. */
  readonly apiVersion?: string;
  /** Per-request timeout; a hung PSP call must not hang the caller forever. */
  readonly timeoutMs?: number;
  /** Webhook replay-protection tolerance (seconds); Stripe's own default. */
  readonly webhookToleranceSeconds?: number;
  /** Clock for the refund reader's 10-minute rule. */
  readonly now?: () => Date;
}

interface StripeErrorBody {
  readonly error?: { readonly code?: string; readonly type?: string; readonly message?: string };
}

/** Raised for any non-2xx Stripe response that isn't handled as a documented idempotent no-op. */
export class StripeApiError extends Error {
  readonly status: number;
  readonly stripeCode: string | undefined;
  /** Stripe's `error.type`. */
  readonly stripeType: string | undefined;
  /** Stripe answered with a JSON object (not an error page, not nothing). */
  readonly jsonBody: boolean;

  constructor(
    status: number,
    stripeCode: string | undefined,
    message: string,
    stripeType?: string,
    jsonBody = false,
  ) {
    super(message);
    this.name = "StripeApiError";
    this.status = status;
    this.stripeCode = stripeCode;
    this.stripeType = stripeType;
    this.jsonBody = jsonBody;
  }
}

const DEFAULT_API_BASE = "https://api.stripe.com";
const DEFAULT_API_VERSION = "2024-06-20";
const DEFAULT_TIMEOUT_MS = 10_000;

/** The only statuses that prove a refund was refused, and only with a JSON object body (M1). */
const REFUND_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 402, 403, 404]);
/** How long after sending a refund that Stripe does not list still counts as possibly on its way. */
const REFUND_ABSENCE_GRACE_MS = 10 * 60_000;
const REFUND_LIST_PAGE_SIZE = 100;
const REFUND_LIST_MAX_PAGES = 10;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Production `PaymentProvider` (ADR-0012 §4, C2-2): Stripe over raw REST (`application/
 * x-www-form-urlencoded`, HTTP Basic auth with the secret key, no SDK — D-048's no-SDK convention,
 * same as `KetoAccessControl`/`JwtVerifier`). Every mutating call carries `Idempotency-Key` (Stripe
 * dedupes server-side on it for 24h) so a caller's retry after a timeout can never double-charge —
 * this adapter does not retry internally; that stays the caller's job (the saga activity per ADR-0012
 * §4's own doc comment), this adapter only makes retries SAFE. Card data never transits here — a
 * `PaymentIntentRequest` carries no card fields, only amount/currency/references (G-27).
 *
 * Intents are created with `capture_method: manual` so Stripe's own authorize→capture split matches
 * the domain's (`PaymentIntent` lifecycle, `AuthorizePayment`/`CapturePaymentLifecycle`) — a webhook
 * later confirms truth, this adapter's calls only initiate (doc comment on `PaymentProvider`).
 */
export class StripePaymentProvider implements PaymentProvider, RefundOutcomeReader {
  private readonly options: StripePaymentProviderOptions;

  constructor(options: StripePaymentProviderOptions) {
    this.options = options;
  }

  async createIntent(request: PaymentIntentRequest): Promise<ProviderIntent> {
    const body = await this.request("POST", "/v1/payment_intents", request.idempotencyKey, {
      amount: String(request.amountMinor),
      currency: request.currency.toLowerCase(),
      capture_method: "manual",
      "automatic_payment_methods[enabled]": "true",
      "metadata[order_ref]": request.orderRef,
      "metadata[tenant_id]": request.tenantId,
    });
    const intent = body as { readonly id: string; readonly client_secret?: string | null };
    return {
      providerIntentId: intent.id,
      ...(intent.client_secret != null ? { clientHandle: intent.client_secret } : {}),
    };
  }

  async capture(providerIntentId: string, idempotencyKey: string): Promise<void> {
    await this.request(
      "POST",
      `/v1/payment_intents/${encodeURIComponent(providerIntentId)}/capture`,
      idempotencyKey,
      {},
    );
  }

  /** Idempotent per the port contract: a cancel of an already-canceled/already-succeeded intent is a no-op success. */
  async cancel(providerIntentId: string, idempotencyKey: string): Promise<void> {
    try {
      await this.request(
        "POST",
        `/v1/payment_intents/${encodeURIComponent(providerIntentId)}/cancel`,
        idempotencyKey,
        {},
      );
    } catch (error) {
      if (
        error instanceof StripeApiError &&
        error.stripeCode === "payment_intent_unexpected_state"
      ) {
        this.options.logger.info(
          "stripe cancel: intent already in a terminal state, treating as no-op",
          {
            providerIntentId,
          },
        );
        return;
      }
      throw error;
    }
  }

  async refund(
    providerIntentId: string,
    amountMinor: number,
    idempotencyKey: string,
    context?: RefundRequestContext,
  ): Promise<void> {
    let body: unknown;
    try {
      body = await this.request("POST", "/v1/refunds", idempotencyKey, {
        payment_intent: providerIntentId,
        amount: String(amountMinor),
        // Our id, so `readRefundOutcome` can find this refund again.
        ...(context === undefined ? {} : { "metadata[refund_id]": context.refundId }),
      });
    } catch (error) {
      if (
        error instanceof StripeApiError &&
        error.jsonBody &&
        REFUND_REFUSAL_STATUSES.has(error.status) &&
        error.stripeType !== "idempotency_error"
      ) {
        throw new RefundRefusedError(error.message, { cause: error });
      }
      throw error;
    }
    // A 2xx only says the refund object exists; its `status` says whether the money moved.
    const status = isObject(body) ? body["status"] : undefined;
    if (status === "succeeded") return;
    if (status === "failed" || status === "canceled") {
      throw new RefundRefusedError(`Stripe refund ${status}`);
    }
    throw new StripeApiError(200, undefined, "Stripe refund is not confirmed yet");
  }

  async readRefundOutcome(query: RefundOutcomeQuery): Promise<RefundOutcome> {
    try {
      return await this.findRefund(query);
    } catch (error) {
      this.options.logger.warn("stripe refund outcome read failed", {
        refundId: query.refundId,
        error: error instanceof Error ? error.name : "UNKNOWN",
      });
      return "unknown";
    }
  }

  /**
   * Reads the payment intent's refunds and looks for ours (`metadata.refund_id`). Never sends.
   * A succeeded match of our amount is final at once; every other answer needs the whole list.
   */
  private async findRefund(query: RefundOutcomeQuery): Promise<RefundOutcome> {
    // Taken before listing: a slow listing must not push the refund past the grace period.
    const age = (this.options.now?.() ?? new Date()).getTime() - query.sentAt.getTime();
    const matches: Record<string, unknown>[] = [];
    /** A refund of our amount that carries no id of ours may be ours (sent before ids were sent). */
    let untaggedSameAmount = false;
    let after: string | undefined;

    for (let pages = 0; pages < REFUND_LIST_MAX_PAGES; pages += 1) {
      const params = new URLSearchParams({
        payment_intent: query.providerRef,
        limit: String(REFUND_LIST_PAGE_SIZE),
        ...(after === undefined ? {} : { starting_after: after }),
      });
      const body = await this.request("GET", `/v1/refunds?${params.toString()}`, undefined);
      if (!isObject(body)) return "unknown";
      const { data, has_more: hasMore } = body;
      if (!Array.isArray(data) || typeof hasMore !== "boolean") return "unknown";

      let lastId: unknown;
      for (const entry of data as readonly unknown[]) {
        if (!isObject(entry)) return "unknown";
        lastId = entry["id"];
        const metadata = entry["metadata"];
        const refundId = isObject(metadata) ? metadata["refund_id"] : undefined;
        if (refundId === query.refundId) {
          if (entry["status"] === "succeeded" && entry["amount"] === query.amountMinor) {
            return "completed";
          }
          matches.push(entry);
        } else if (
          (typeof refundId !== "string" || refundId === "") &&
          entry["amount"] === query.amountMinor
        ) {
          untaggedSameAmount = true;
        }
      }

      if (!hasMore) {
        if (matches.length > 0) {
          const allRefused = matches.every(
            (match) =>
              match["amount"] === query.amountMinor &&
              (match["status"] === "failed" || match["status"] === "canceled"),
          );
          return allRefused ? "refused" : "unknown";
        }
        if (untaggedSameAmount) return "unknown";
        // An invalid `sentAt` makes the age NaN, which never releases.
        return age >= REFUND_ABSENCE_GRACE_MS ? "refused" : "unknown";
      }
      if (typeof lastId !== "string" || lastId === "") return "unknown";
      after = lastId;
    }
    return "unknown";
  }

  async verifyWebhook(payload: Uint8Array, signature: string): Promise<boolean> {
    const valid = verifyStripeSignature({
      payload,
      signatureHeader: signature,
      secret: this.options.webhookSecret,
      toleranceSeconds: this.options.webhookToleranceSeconds,
    });
    if (!valid) {
      this.options.logger.warn("stripe webhook signature verification failed");
    }
    return valid;
  }

  /** A GET passes neither a key nor a form: `fetch` refuses a GET with a body. */
  private async request(
    method: "GET" | "POST",
    path: string,
    idempotencyKey: string | undefined,
    form?: Record<string, string>,
  ): Promise<unknown> {
    const controller = new AbortController();
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.options.fetch(
        `${this.options.apiBase ?? DEFAULT_API_BASE}${path}`,
        {
          method,
          headers: {
            Authorization: `Basic ${Buffer.from(`${this.options.secretKey}:`).toString("base64")}`,
            ...(form === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
            ...(idempotencyKey === undefined ? {} : { "Idempotency-Key": idempotencyKey }),
            "Stripe-Version": this.options.apiVersion ?? DEFAULT_API_VERSION,
          },
          ...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
          signal: controller.signal,
        },
      );
      const raw = await response.text();
      const isError = response.status < 200 || response.status >= 300;
      let parsed: unknown;
      try {
        parsed = raw.length > 0 ? JSON.parse(raw) : {};
      } catch (parseError) {
        if (isError) {
          throw new StripeApiError(
            response.status,
            undefined,
            `Stripe API request failed with status ${response.status} and a non-JSON body`,
          );
        }
        throw new StripeApiError(
          response.status,
          undefined,
          `Stripe API returned a successful status but an unparseable body: ${String(parseError)}`,
        );
      }
      if (isError) {
        const errorBody: StripeErrorBody = isObject(parsed) ? parsed : {};
        throw new StripeApiError(
          response.status,
          errorBody.error?.code,
          errorBody.error?.message ?? `Stripe API request failed with status ${response.status}`,
          errorBody.error?.type,
          raw.length > 0 && isObject(parsed),
        );
      }
      return parsed;
    } finally {
      clearTimeout(timeout);
    }
  }
}
