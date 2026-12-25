import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { Order } from "@platform/orders";
import {
  isWellFormedProviderKey,
  RefundUnconfirmedError,
  type PaymentIntent,
} from "@platform/payments";
import { ValidationError, toErrorEnvelope } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";

/**
 * Phase A.1 security fix (F-03): this used to accept a caller-supplied `amountMinor`/`currency`
 * with no server-side check against the order it names, so a manipulated amount flowed straight
 * into the opened payment intent. The fix drops both from the accepted shape; the handler
 * re-derives them from the authoritative `Order` (`orders:read`'s own `getOrder`, already wired on
 * this same admin composition) named by `orderRef`.
 */
/**
 * A payment method key, checked for SHAPE only. Which keys exist is decided by the providers
 * registered at composition time, and Payments refuses one nothing registered — this route lists no
 * provider names, so adding a provider never edits it.
 */
const providerKey = z.string().refine(isWellFormedProviderKey, "Malformed payment method key");

const createIntentBody = z
  .object({
    orderRef: z.string().min(1),
    /**
     * WP-13 decision 3: the payment method is stated by the caller and never inferred. A staff
     * member opening an intent names the method the customer chose.
     */
    provider: providerKey,
  })
  .strict();
const codCollectionBody = z
  .object({ collectedAmountMinor: z.number().int().positive(), currency: z.string().length(3) })
  .strict();
/**
 * WRITE-ONLY credentials: accepted here, sealed by the vault before storage, never echoed back by
 * any response (see `MerchantPaymentSettingsDto`, which has no field a secret could occupy).
 */
const settingsBody = z
  .object({
    enabledMethods: z.array(providerKey).min(1).optional(),
    /**
     * Per provider: its own non-secret `config` (shaped and validated by that provider's
     * registration, not here) and its write-only `credentials` (the field names the provider
     * declares).
     */
    providerSettings: z
      .record(
        providerKey,
        z
          .object({
            config: z.record(z.string(), z.unknown()).optional(),
            credentials: z.record(z.string(), z.string().min(1).max(512)),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();
const paymentIntentIdParams = z.object({ paymentIntentId: z.string().min(1) });
const authorizeBody = z.object({
  pspReference: z.string().min(1),
  paymentMethodToken: z.string().min(1),
  paymentMethodBrand: z.string().optional(),
  authorizedAmountMinor: z.number().int().positive(),
});
const refundBody = z.object({
  amountMinor: z.number().int().positive(),
  currency: z.string().length(3),
});
/** uuid here, unlike the older routes: a malformed id is a 422 and never reaches a query. */
const refundOfIntentParams = z.object({
  paymentIntentId: z.string().uuid(),
  refundId: z.string().uuid(),
});
/** Strict: who decided is the signed-in person, so a body that names someone is refused. */
const refundSettlementBody = z
  .object({ outcome: z.enum(["paid", "not_paid"]), note: z.string().trim().min(1).max(500) })
  .strict();

/**
 * `PaymentIntent` (`@platform/payments`) is an `Entity`: `props`/`_id` are only TS-`protected`,
 * erased at runtime, so returning it directly would serialize its internals verbatim over the
 * wire — the same defect `admin-routes.ts`'s `toOrderListItemDto` documents and fixes for Orders.
 * This route is authenticated, not public, but the same leak applies, so it gets the same explicit,
 * flat, hand-typed DTO rather than a passthrough.
 */
export interface PaymentIntentDto {
  readonly id: string;
  readonly orderRef: string;
  /** The method the shopper selected (a registered provider key). */
  readonly provider: string;
  readonly status: string;
  readonly currency: string;
  readonly amountMinor: number;
  readonly authorizedAmountMinor: number | null;
  readonly capturedAmountMinor: number;
  /** Completed refunds only: a failed or unconfirmed one is not known to have been paid. */
  readonly refundedAmountMinor: number;
  readonly pspReference: string | null;
  /** The first charge's own timestamp — real, derived from `charges`, never fabricated. */
  readonly capturedAt: string | null;
  /** The most recent COMPLETED refund's own timestamp — real, derived from `refunds`, never fabricated. */
  readonly refundedAt: string | null;
}

function toPaymentIntentDto(intent: PaymentIntent): PaymentIntentDto {
  const refunds = intent.refunds
    .filter((refund) => refund.status === "completed")
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  return {
    id: intent.id.toString(),
    orderRef: intent.orderRef,
    provider: intent.provider,
    status: intent.status.value,
    currency: intent.amount.currency,
    amountMinor: intent.amount.amountMinor,
    authorizedAmountMinor: intent.authorizedAmount?.amountMinor ?? null,
    capturedAmountMinor: intent.charges.reduce((sum, charge) => sum + charge.amount.amountMinor, 0),
    refundedAmountMinor: refunds.reduce((sum, refund) => sum + refund.amount.amountMinor, 0),
    pspReference: intent.pspReference?.value ?? null,
    capturedAt: intent.charges[0]?.occurredAt.toISOString() ?? null,
    refundedAt: refunds[refunds.length - 1]?.occurredAt.toISOString() ?? null,
  };
}

/**
 * A 202 (the provider did not confirm) leaves this route as 409: it has no `attemptId`, and its callers
 * read any 2xx as a paid refund (M8, N9).
 */
function refundUnconfirmedConflict(body: unknown): AdminResponse {
  const { refundId, amountMinor, currency } = body as {
    readonly refundId?: string;
    readonly amountMinor?: number;
    readonly currency?: string;
  };
  return {
    status: 409,
    body: {
      ...toErrorEnvelope(new RefundUnconfirmedError()),
      refundId,
      amountMinor,
      currency,
    },
  };
}

/**
 * The Payments admin HTTP surface (Sprint 4.8 — Payments' first HTTP transport, per
 * `SPRINT_4_8_PAYMENTS_CORE_REPORT.md` §2: "new PaymentsAdminController + payments-routes (5
 * versioned zod routes under /payment-intents)"). Pure delegation — zod validates the boundary,
 * the facade authorizes + audits (AdminGuard), the context owns all behavior.
 */
export function paymentsRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "POST",
      path: "/payment-intents",
      version: 1,
      permission: "payments:create_intent",
      idempotent: true,
      summary: "Open a payment intent for an order (creates the PSP-side intent too)",
      schema: { body: createIntentBody },
      handle: async ({ body, context }): Promise<AdminResponse> => {
        const orderResponse = await admin.orders.getOrder(context.principal, {
          tenantId: context.tenantId,
          orderId: body.orderRef,
        });
        if (orderResponse.status < 200 || orderResponse.status >= 300) {
          return orderResponse;
        }
        const order = orderResponse.body as Order;
        return admin.payments.createIntent(context.principal, {
          orderRef: body.orderRef,
          provider: body.provider,
          amountMinor: order.totalAmount().amountMinor,
          currency: order.currency,
          tenantId: context.tenantId,
        });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/payments/settings",
      version: 1,
      permission: "payments:read_settings",
      summary: "The merchant's payment settings: which methods are offered (never any credential)",
      schema: {},
      handle: ({ context }) =>
        admin.payments.getSettings(context.principal, { tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "PUT",
      path: "/payments/settings",
      version: 1,
      permission: "payments:update_settings",
      summary:
        "Enable/disable payment methods and set each provider's configuration and credentials (write-only; sealed before storage)",
      schema: { body: settingsBody },
      handle: ({ body, context }) =>
        admin.payments.updateSettings(context.principal, {
          tenantId: context.tenantId,
          ...body,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/cod-collection",
      version: 1,
      permission: "payments:confirm_cod_collection",
      idempotent: true,
      summary:
        "Confirm that cash was collected on delivery — the ONLY action that marks a cash-on-delivery payment paid",
      schema: { params: paymentIntentIdParams, body: codCollectionBody },
      handle: ({ params, body, context }) =>
        admin.payments.confirmCodCollection(context.principal, {
          tenantId: context.tenantId,
          paymentIntentId: params.paymentIntentId,
          ...body,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/authorize",
      version: 1,
      permission: "payments:authorize",
      idempotent: true,
      summary: "Record the PSP's authorization (reference + tokenized method)",
      schema: { params: paymentIntentIdParams, body: authorizeBody },
      handle: ({ params, body, context }) =>
        admin.payments.authorize(context.principal, {
          paymentIntentId: params.paymentIntentId,
          ...body,
          tenantId: context.tenantId,
        }),
    }),
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/capture",
      version: 1,
      permission: "payments:capture",
      idempotent: true,
      summary: "Request capture from the PSP",
      schema: { params: paymentIntentIdParams },
      handle: ({ params, context }) =>
        admin.payments.capture(context.principal, { ...params, tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/refund",
      version: 1,
      permission: "payments:refund",
      summary: "Request a refund from the PSP (requires an Idempotency-Key header)",
      schema: { params: paymentIntentIdParams, body: refundBody },
      /**
       * Phase A.6 fix: this route used to call `refundLifecycle` with no `idempotencyKey` at all,
       * so every client retry (timeout, double-click, at-least-once delivery) minted a BRAND NEW
       * `Refund` reservation and a brand new PSP idempotency key — `RefundPaymentLifecycle` and
       * `PaymentIntent.requestRefund` already fully support a caller-supplied `idempotencyKey`
       * (Phase A.5, proven safe for the Returns path's `<returnId>:refund`); this route simply
       * never fed one in. The fix is additive-only at this HTTP boundary: read the standard
       * `Idempotency-Key` header (same convention `stripe-signature` uses, `payments-webhook-
       * routes.ts`) and thread it straight into the existing, already-safe domain mechanism — no
       * new idempotency system. Deliberately NOT using the generic `idempotent: true` transport
       * response-cache (used by `create`/`authorize`/`capture` above): that mechanism blindly
       * replays a cached response for a REUSED key regardless of body content, which would silently
       * mask a same-key-different-amount tamper attempt instead of rejecting it — the domain-level
       * check (`PaymentIntent.requestRefund`) already does the correct thing. A missing/empty key
       * fails closed (422 VALIDATION, this repo's existing convention for a boundary validation
       * failure — `merchandise-resolution.ts`'s `merchandiseUnresolvedResponse`) rather than silently
       * defaulting to unsafe no-dedup behavior, per this mutation's real external PSP effect.
       */
      handle: ({ params, body, context }) => {
        const idempotencyKey = firstHeader(context.headers?.["idempotency-key"]);
        if (idempotencyKey === undefined || idempotencyKey.length === 0) {
          return Promise.resolve({
            status: 422,
            body: toErrorEnvelope(
              new ValidationError("Idempotency-Key header is required for refund requests", [
                { field: "idempotency-key", message: "Idempotency-Key header is required" },
              ]),
            ),
          });
        }
        return admin.payments
          .refund(context.principal, {
            paymentIntentId: params.paymentIntentId,
            ...body,
            idempotencyKey,
            tenantId: context.tenantId,
          })
          .then((response) =>
            response.status === 202 ? refundUnconfirmedConflict(response.body) : response,
          );
      },
    }),
    // Neither is `idempotent`: a stored answer would hide what became of the refund since.
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/refunds/:refundId/settlement",
      version: 1,
      permission: "payments:refund",
      summary: "Say whether a refund the provider did not confirm was paid",
      schema: { params: refundOfIntentParams, body: refundSettlementBody },
      handle: async ({ params, body, context: { principal, tenantId } }) => {
        const answer = await admin.payments.settleRefund(principal, {
          ...params,
          ...body,
          tenantId,
        });
        await admin.orderRefundPage.tellOrder(tenantId, params.paymentIntentId, answer);
        return answer;
      },
    }),
    defineRoute({
      method: "POST",
      path: "/payment-intents/:paymentIntentId/refunds/:refundId/check",
      version: 1,
      permission: "payments:refund",
      summary: "Ask the provider again about an unconfirmed refund (never sends money)",
      schema: { params: refundOfIntentParams },
      handle: async ({ params, context: { principal, tenantId } }) => {
        const answer = await admin.payments.checkRefund(principal, { ...params, tenantId });
        await admin.orderRefundPage.tellOrder(tenantId, params.paymentIntentId, answer);
        return answer;
      },
    }),
    defineRoute({
      method: "GET",
      path: "/payment-intents/:paymentIntentId",
      version: 1,
      permission: "payments:read",
      summary: "Get a single payment intent",
      schema: { params: paymentIntentIdParams },
      handle: async ({ params, context }): Promise<AdminResponse> => {
        const response = await admin.payments.getPaymentIntent(context.principal, {
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) {
          return response;
        }
        return { status: 200, body: toPaymentIntentDto(response.body as PaymentIntent) };
      },
    }),
  ] as readonly RouteDefinition[];
}

/** Same convention as `payments-webhook-routes.ts`'s own `firstHeader` — self-contained per file, not exported. */
function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  // Not `Array.isArray(value)`: its stdlib type guard narrows to `any[]`, not `readonly string[]`
  // (a long-standing TS lib gap), which would make `value[0]` below resolve to `any`.
  if (typeof value === "string") return value;
  if (value === undefined) return undefined;
  return value[0];
}
