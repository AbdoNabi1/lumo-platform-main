import {
  RefundRefusedError,
  type OffSessionCharge,
  type OffSessionChargeRequest,
  type OffSessionCharger,
  type PaymentIntentRequest,
  type PaymentProvider,
  type ProviderIntent,
} from "@platform/contracts";
import type { Logger } from "@platform/utils";
import { verifyPaymobSignature } from "./webhook-signature";

/** Minimal fetch shape — injectable so tests never make a real network call (same as `psp-stripe`). */
export type HttpFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{ readonly status: number; text(): Promise<string> }>;

/**
 * Regions this adapter supports, with the API host and the Unified Checkout host Paymob documents
 * for each (developers.paymob.com "Overview" base URLs and "Unified Checkout (Redirection)", both
 * read 2026-09-23). Oman is deliberately absent: its currency (OMR) has three decimal places and
 * the docs do not say what "cents" means for it, so an `amountMinor` could be off by 10x. Add it
 * only once that is documented.
 */
const REGIONS = {
  egy: { api: "https://accept.paymob.com", checkout: "https://eg.checkout.paymob.com" },
  ksa: { api: "https://ksa.paymob.com", checkout: "https://ksa.checkout.paymob.com" },
  uae: { api: "https://uae.paymob.com", checkout: "https://uae.checkout.paymob.com" },
} as const;

export type PaymobRegion = keyof typeof REGIONS;

export function isPaymobRegion(value: string): value is PaymobRegion {
  return Object.prototype.hasOwnProperty.call(REGIONS, value);
}

export interface PaymobPaymentProviderOptions {
  /** Paymob SECRET key (`egy_sk_…`) — authorises API calls. Never logged, never persisted here. */
  readonly secretKey: string;
  /** The merchant's HMAC secret — verifies callbacks. */
  readonly hmacSecret: string;
  /** Paymob PUBLIC key (`egy_pk_…`) — half of the Unified Checkout URL. */
  readonly publicKey: string;
  /** The card (or wallet) integration id payments are created against. */
  readonly integrationId: number;
  /**
   * The MOTO integration id merchant-initiated charges are created against. NOT on by default: Paymob
   * must enable a MOTO-type integration on the account. Absent ⇒ `chargeStoredMethod` refuses before
   * sending anything — it never falls back to the card integration above.
   */
  readonly motoIntegrationId?: number;
  readonly region: PaymobRegion;
  readonly fetch: HttpFetch;
  readonly logger: Logger;
  /** Optional per-intention callback URLs (otherwise the integration's dashboard settings apply). */
  readonly notificationUrl?: string;
  readonly redirectionUrl?: string;
  readonly timeoutMs?: number;
}

/** Raised for any non-2xx Paymob response, or a 2xx one that reports failure / lacks what we need. */
export class PaymobApiError extends Error {
  readonly status: number;
  /** The provider answered with a JSON object (not an error page, not nothing). */
  readonly jsonBody: boolean;

  constructor(status: number, message: string, jsonBody = false) {
    super(message);
    this.name = "PaymobApiError";
    this.status = status;
    this.jsonBody = jsonBody;
  }
}

/** The only statuses that prove a refund was refused, and only with a JSON object body (M1). */
const REFUND_REFUSAL_STATUSES: ReadonlySet<number> = new Set([400, 401, 403, 404, 422]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Raised for a `PaymentProvider` operation Paymob's API has no faithful equivalent for. Thrown
 * rather than returning success: a no-op that reports success would let the domain record a
 * capture/cancellation that never happened.
 */
export class PaymobUnsupportedOperationError extends Error {
  readonly operation: string;

  constructor(operation: string, reason: string) {
    super(`Paymob does not support "${operation}" through this adapter: ${reason}`);
    this.name = "PaymobUnsupportedOperationError";
    this.operation = operation;
  }
}

/**
 * Raised when a merchant-initiated charge is requested but no MOTO integration id is configured.
 * Thrown before any request: the alternative (a normal sale on the card integration) needs a payer to
 * confirm, and would present an on-session payment as a charge that merely failed.
 */
export class PaymobMitNotConfiguredError extends Error {
  constructor() {
    super(
      "Paymob merchant-initiated charging needs a MOTO integration id (Paymob must enable one on the account); none is configured",
    );
    this.name = "PaymobMitNotConfiguredError";
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * The API rejects an intention without billing_data (documented 400: `phone_number` "This field is
 * required."), but the shared port carries no customer identity and is not widened for Paymob. The
 * fields are filled with Paymob's own placeholder convention ("NA", as in its published samples); a
 * payer supplies real details on the hosted page, and a merchant-initiated charge has none to give.
 */
const PLACEHOLDER_BILLING_DATA = {
  first_name: "NA",
  last_name: "NA",
  email: "na@example.invalid",
  phone_number: "NA",
  apartment: "NA",
  floor: "NA",
  street: "NA",
  building: "NA",
  city: "NA",
  state: "NA",
  country: "NA",
  postal_code: "NA",
} as const;

/**
 * Production `PaymentProvider` for Paymob (raw REST, no SDK — D-048), created per request from a
 * merchant's own credentials (`TenantPaymentProviderResolver`, ADR-0014): one instance holds ONE
 * merchant's secret key and must never be shared across tenants.
 *
 * Sources for every shape below: Paymob's developer docs (Create Intention, HMAC Transaction
 * Callback, Unified Checkout redirection; read 2026-09-23) and Paymob's official Postman
 * collections (`PaymobAccept/API-Postman-Collections`, "Refund & Void & Capture APIs").
 *
 * Where the port's shape does not fit Paymob (each marked at its exact point below):
 *  - `capture`: a Paymob card "sale" is captured when the customer pays; there is no separate
 *    capture step to request. (Paymob's Capture API exists but only for `Auth`-type integrations
 *    and addresses a transaction id we do not have until the callback.) Unsupported.
 *  - `cancel`: no cancel-intention call. An unpaid intention just expires. Unsupported.
 *  - `refund`: addresses a Paymob TRANSACTION id (from the signed callback), not the intention's
 *    order id — so the payments context stores it (`providerTransactionRef`) and passes it here.
 *    Paymob's refund call takes no idempotency key, so `idempotencyKey` cannot be honoured by the
 *    provider; the payments domain's own durable refund reservation is the only double-refund
 *    guard, and this adapter — like the Stripe one — does not retry internally.
 */
export class PaymobPaymentProvider implements PaymentProvider, OffSessionCharger {
  private readonly options: PaymobPaymentProviderOptions;

  constructor(options: PaymobPaymentProviderOptions) {
    this.options = options;
  }

  async createIntent(request: PaymentIntentRequest): Promise<ProviderIntent> {
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new Error("Paymob createIntent: amountMinor must be a positive integer");
    }
    const body = await this.post("/v1/intention/", {
      amount: request.amountMinor,
      currency: request.currency.toUpperCase(),
      payment_methods: [this.options.integrationId],
      items: [
        {
          name: `Order ${request.orderRef}`,
          amount: request.amountMinor,
          description: `Order ${request.orderRef}`,
          quantity: 1,
        },
      ],
      // See PLACEHOLDER_BILLING_DATA: the customer supplies real details on the hosted page.
      billing_data: PLACEHOLDER_BILLING_DATA,
      // Echoed back as `order.merchant_order_id` — useful for support, but UNSIGNED, so nothing
      // in this codebase correlates on it (see webhook-signature.ts).
      special_reference: request.idempotencyKey,
      ...(this.options.notificationUrl !== undefined
        ? { notification_url: this.options.notificationUrl }
        : {}),
      ...(this.options.redirectionUrl !== undefined
        ? { redirection_url: this.options.redirectionUrl }
        : {}),
    });

    const orderId = (body as { intention_order_id?: unknown }).intention_order_id;
    const clientSecret = (body as { client_secret?: unknown }).client_secret;
    if (
      (typeof orderId !== "number" && typeof orderId !== "string") ||
      typeof clientSecret !== "string" ||
      clientSecret.length === 0
    ) {
      throw new PaymobApiError(
        201,
        "Paymob create-intention response lacked intention_order_id or client_secret",
      );
    }
    const checkout = new URL(REGIONS[this.options.region].checkout);
    checkout.searchParams.set("publicKey", this.options.publicKey);
    checkout.searchParams.set("clientSecret", clientSecret);
    return { providerIntentId: String(orderId), clientHandle: checkout.toString() };
  }

  capture(_providerIntentId: string, _idempotencyKey: string): Promise<void> {
    // DOES NOT FIT THE PORT: `capture` assumes an authorize→capture split (Stripe intents are
    // created `capture_method: manual`). A Paymob sale settles at payment time; the "captured"
    // signal is the signed callback, which drives `RecordWebhook`. Reporting success here would
    // record a capture nobody requested.
    return Promise.reject(
      new PaymobUnsupportedOperationError(
        "capture",
        "a Paymob sale is captured when the customer pays; the signed callback is the capture signal",
      ),
    );
  }

  cancel(_providerIntentId: string, _idempotencyKey: string): Promise<void> {
    // DOES NOT FIT THE PORT: the port promises an idempotent no-op success for a never-captured
    // intent, but Paymob has no way to cancel one — the customer could still pay it after we
    // marked it cancelled. Refusing is safer than a silent no-op.
    return Promise.reject(
      new PaymobUnsupportedOperationError(
        "cancel",
        "Paymob exposes no cancel-intention call; an unpaid intention only expires",
      ),
    );
  }

  async refund(
    providerTransactionRef: string,
    amountMinor: number,
    _idempotencyKey: string,
  ): Promise<void> {
    // `_idempotencyKey` is unusable: Paymob's refund call accepts none (see class doc).
    if (!/^\d+$/.test(providerTransactionRef)) {
      // Nothing is sent, so this is a proven refusal.
      throw new RefundRefusedError(
        "Paymob refund needs the numeric Paymob transaction id (from the signed callback), " +
          "not an intention or order reference",
      );
    }
    let body: unknown;
    try {
      body = await this.post("/api/acceptance/void_refund/refund", {
        transaction_id: Number(providerTransactionRef),
        amount_cents: amountMinor,
      });
    } catch (error) {
      if (
        error instanceof PaymobApiError &&
        error.jsonBody &&
        REFUND_REFUSAL_STATUSES.has(error.status)
      ) {
        throw new RefundRefusedError(error.message, { cause: error });
      }
      throw error;
    }
    // The legacy transaction endpoints answer HTTP 200 with the resulting transaction object, whose
    // `success` flag carries the outcome. The docs do not publish this response, so it is read
    // defensively: only a clear, non-pending boolean decides; anything else is not confirmed.
    const answer = isObject(body) ? body : {};
    if (answer["success"] === true && answer["pending"] !== true) return;
    if (answer["success"] === false && answer["pending"] !== true) {
      throw new RefundRefusedError("Paymob refund was rejected (success=false)");
    }
    throw new PaymobApiError(
      200,
      "Paymob refund is not confirmed (pending or no clear result)",
      true,
    );
  }

  /**
   * MIT — a merchant-initiated charge of a saved card token, no payer present. The flow and shapes are
   * Paymob's own (official Postman collection, "Pay with saved card" → MIT): create an intention on
   * the MOTO integration, then POST `/api/acceptance/payments/pay` with the token as a `TOKEN` source
   * and the intention's payment key. Resolves only for an APPROVED, non-pending transaction for
   * exactly the requested amount; anything else throws, so the caller can never record a collection
   * that did not happen. The token is never logged and never appears in an error message.
   *
   * Idempotency: Paymob's API takes no idempotency key. `special_reference` carries the caller's key
   * and the docs call it "unique per transaction" — the only dedupe lever the intention offers. The
   * durable guard against a double charge is the caller's (`CollectInvoice`'s deterministic key and
   * its invoice state machine), not this adapter's.
   */
  async chargeStoredMethod(request: OffSessionChargeRequest): Promise<OffSessionCharge> {
    const motoIntegrationId = this.options.motoIntegrationId;
    if (motoIntegrationId === undefined) throw new PaymobMitNotConfiguredError();
    if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
      throw new Error("Paymob chargeStoredMethod: amountMinor must be a positive integer");
    }
    if (request.storedMethodToken.length === 0) {
      throw new Error("Paymob chargeStoredMethod: no stored method token");
    }
    if (request.idempotencyKey.length === 0) {
      throw new Error("Paymob chargeStoredMethod: an idempotency key is required");
    }

    const intention = await this.post("/v1/intention/", {
      amount: request.amountMinor,
      currency: request.currency.toUpperCase(),
      payment_methods: [motoIntegrationId],
      items: [
        {
          name: `Order ${request.orderRef}`,
          amount: request.amountMinor,
          description: `Order ${request.orderRef}`,
          quantity: 1,
        },
      ],
      billing_data: PLACEHOLDER_BILLING_DATA,
      special_reference: request.idempotencyKey,
    });
    const orderId = (intention as { intention_order_id?: unknown }).intention_order_id;
    const keys = (intention as { payment_keys?: unknown }).payment_keys;
    const paymentKey = Array.isArray(keys)
      ? (keys as readonly { integration?: unknown; key?: unknown }[]).find(
          (entry) => entry.integration === motoIntegrationId,
        )?.key
      : undefined;
    if (
      (typeof orderId !== "number" && typeof orderId !== "string") ||
      typeof paymentKey !== "string" ||
      paymentKey.length === 0
    ) {
      throw new PaymobApiError(
        201,
        "Paymob MOTO intention response lacked intention_order_id or a payment key for the MOTO integration",
      );
    }

    // Paymob's collection sends no Authorization header on this call: the payment key is its credential.
    const paid = (await this.post(
      "/api/acceptance/payments/pay",
      {
        source: { identifier: request.storedMethodToken, subtype: "TOKEN" },
        payment_token: paymentKey,
      },
      { authorize: false },
    )) as Record<string, unknown>;
    if (
      paid["success"] !== true ||
      paid["pending"] === true ||
      paid["error_occured"] === true ||
      paid["txn_response_code"] !== "APPROVED" ||
      paid["amount_cents"] !== request.amountMinor
    ) {
      // Nothing from the response is echoed: the charge was not collected, and that is all a caller
      // may act on. (`data.message` is a human string, kept out of exceptions and logs.)
      throw new PaymobApiError(
        200,
        "Paymob merchant-initiated charge was not approved (declined, pending or mismatched)",
      );
    }
    return { providerReference: String(orderId) };
  }

  verifyWebhook(payload: Uint8Array, signature: string): Promise<boolean> {
    const valid = verifyPaymobSignature({
      payload,
      signature,
      secret: this.options.hmacSecret,
    });
    if (!valid) {
      this.options.logger.warn("paymob webhook signature verification failed");
    }
    return Promise.resolve(valid);
  }

  private async post(
    path: string,
    body: unknown,
    { authorize = true }: { readonly authorize?: boolean } = {},
  ): Promise<unknown> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    try {
      const response = await this.options.fetch(`${REGIONS[this.options.region].api}${path}`, {
        method: "POST",
        headers: {
          ...(authorize ? { Authorization: `Token ${this.options.secretKey}` } : {}),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const raw = await response.text();
      let parsed: unknown;
      try {
        parsed = raw.length > 0 ? JSON.parse(raw) : {};
      } catch {
        // The raw body is not echoed: an error page can reflect request headers back.
        throw new PaymobApiError(
          response.status,
          `Paymob API responded ${response.status} with a non-JSON body`,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        const detail = isObject(parsed) ? parsed["detail"] : undefined;
        // `detail` is Paymob's text: the secret key is cut out in case it is echoed back.
        throw new PaymobApiError(
          response.status,
          `Paymob API request failed with status ${response.status}` +
            (typeof detail === "string"
              ? `: ${detail.replaceAll(this.options.secretKey, "[redacted]")}`
              : ""),
          raw.length > 0 && isObject(parsed),
        );
      }
      return parsed;
    } finally {
      clearTimeout(timeout);
    }
  }
}
