import { RoleTableAccessControl } from "@platform/auth";
import type {
  AuthenticatedIdentity,
  Authenticator,
  Cache,
  IdempotencyClaim,
  IdempotencyKeyStore,
  PaymentProvider,
  ProviderIntent,
  RefundOutcome,
  RefundOutcomeQuery,
  RefundOutcomeReader,
} from "@platform/contracts";
import { JsonEventSerializer } from "@platform/domain-events";
import { HealthRegistry } from "@platform/health";
import { createHttpServer, headerTenantResolver, registerRoutes } from "@platform/http";
import { InMemoryStaffDirectory, type OrderController } from "@platform/orders";
import type { PaymentController, PaymentIntent } from "@platform/payments";
import { logger } from "@platform/utils";
import { wireAdmin, type WiredAdmin } from "../../composition";
import { InMemoryAuditTrail } from "../../infrastructure/in-memory-audit-trail";
import { AdminGuard } from "../../interfaces/admin-guard";
import { adminRoutes } from "../admin-routes";
import { adminStaff, HARNESS_TENANT } from "./orders-harness";

/**
 * TEST SUPPORT ONLY (wave 3b-2a): refund routes over the real HTTP pipeline, the real Orders and Payments use
 * cases (in memory), a movable clock and a scripted provider. The payment store keeps one live object per
 * intent, so nothing here proves a race; `services/payments` does that.
 */

export const T0 = new Date("2026-12-01T10:00:00.000Z");
export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const TOTAL_MINOR = 1000;
export const OTHER_TENANT = "shop-b";

export class ScriptedRefundProvider implements PaymentProvider {
  readonly refunds: { readonly amountMinor: number; readonly idempotencyKey: string }[] = [];
  /** Runs inside every `refund` call; throwing is the provider's answer. */
  onRefund: () => void = () => {};
  private intents = 0;

  createIntent(): Promise<ProviderIntent> {
    this.intents += 1;
    return Promise.resolve({
      providerIntentId: `pi_${this.intents}`,
      clientHandle: `cs_${this.intents}`,
    });
  }
  capture(): Promise<void> {
    return Promise.resolve();
  }
  cancel(): Promise<void> {
    return Promise.resolve();
  }
  verifyWebhook(): Promise<boolean> {
    return Promise.resolve(true);
  }
  // eslint-disable-next-line @typescript-eslint/require-await -- a throw must arrive as a rejection
  async refund(_reference: string, amountMinor: number, idempotencyKey: string): Promise<void> {
    this.refunds.push({ amountMinor, idempotencyKey });
    this.onRefund();
  }
}

/** The same provider, able to say what became of a refund. */
export class ReadingRefundProvider extends ScriptedRefundProvider implements RefundOutcomeReader {
  readonly reads: RefundOutcomeQuery[] = [];
  outcome: RefundOutcome = "unknown";

  readRefundOutcome(query: RefundOutcomeQuery): Promise<RefundOutcome> {
    this.reads.push(query);
    return Promise.resolve(this.outcome);
  }
}

const identities: Readonly<Record<string, AuthenticatedIdentity>> = {
  admin: { id: "staff-admin", kind: "staff", roles: ["admin"] },
  operator: { id: "staff-op", kind: "staff", roles: ["operator"] },
  viewer: { id: "staff-viewer", kind: "staff", roles: ["viewer"] },
};

export interface HttpAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export interface SentRequest {
  /** `null` sends no credential. */
  readonly role?: "admin" | "operator" | "viewer" | null;
  readonly tenant?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** `undefined` sends no body and no content type, as today's web build does. */
  readonly body?: unknown;
}

/** One refund put on the payment directly, in the state the test starts from. */
export interface SeededRefund {
  readonly key: string;
  readonly amountMinor?: number;
  readonly reservedAgoMs?: number;
  /** Set: sent that long ago. Unset: never sent. */
  readonly sentAgoMs?: number;
  readonly settled?: "completed" | "failed";
}

export async function refundHttpHarness(
  provider = new ScriptedRefundProvider(),
  over: Partial<Parameters<typeof wireAdmin>[0]> = {},
) {
  let ms = T0.getTime();
  const clock = { now: () => new Date(ms) };
  let ids = 0;
  const idGenerator = over.idGenerator ?? {
    generate: () => `00000000-0000-7000-8000-${(ids += 1).toString(16).padStart(12, "0")}`,
  };
  const admin: WiredAdmin = wireAdmin({
    serializer: new JsonEventSerializer(),
    idGenerator,
    clock,
    accessControl: new RoleTableAccessControl(),
    paymentProvider: provider,
    staffDirectory: new InMemoryStaffDirectory({ "staff-op": "Ahmed" }),
    ...over,
  });
  const orders = (admin.orders as unknown as { readonly orders: OrderController }).orders;
  const payments = (admin.payments as unknown as { readonly payments: PaymentController }).payments;

  const kv = new Map<string, unknown>();
  const responseCache: Cache = {
    get: <T>(key: string) => Promise.resolve((kv.get(`cache:${key}`) as T | undefined) ?? null),
    set: (key, value) => {
      kv.set(`cache:${key}`, JSON.parse(JSON.stringify(value)));
      return Promise.resolve();
    },
    delete: (key) => {
      kv.delete(`cache:${key}`);
      return Promise.resolve();
    },
    has: (key) => Promise.resolve(kv.has(`cache:${key}`)),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: (key): Promise<IdempotencyClaim | null> => {
      if (kv.has(`idem:${key}`)) return Promise.resolve(null);
      kv.set(`idem:${key}`, true);
      return Promise.resolve({
        key,
        token: "t",
        release: () => Promise.resolve(kv.delete(`idem:${key}`)),
      });
    },
  };
  const authenticator: Authenticator = {
    verify: (token) => Promise.resolve(identities[token] ?? null),
  };
  const deps = {
    logger,
    idGenerator,
    authenticator,
    guard: new AdminGuard({
      accessControl: admin.liveAccessControl,
      auditTrail: new InMemoryAuditTrail(),
      clock,
    }),
    tenantResolvers: [headerTenantResolver],
    rateLimiter: {
      consume: () => Promise.resolve({ allowed: true, remaining: 99, retryAfterMs: 0 }),
    },
    rateLimit: { limit: 300, windowMs: 60_000 },
    idempotencyKeys,
    responseCache,
    health: new HealthRegistry(),
    api: { title: "test", description: "test" },
  };
  const app = createHttpServer(deps);
  await registerRoutes(app, deps, adminRoutes(admin));

  const send = async (
    method: "GET" | "POST",
    path: string,
    { role = "admin", tenant = HARNESS_TENANT, headers = {}, body }: SentRequest = {},
  ): Promise<HttpAnswer> => {
    const response = await app.inject({
      method,
      url: `/api/v1${path}`,
      headers: {
        "x-tenant-id": tenant,
        ...(role === null ? {} : { authorization: `Bearer ${role}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    return { status: response.statusCode, body: response.json<Record<string, unknown>>() };
  };

  function expectStatus(answer: { readonly status: number; readonly body: unknown }, what: string) {
    if (answer.status >= 300) {
      throw new Error(`${what} answered ${answer.status}: ${JSON.stringify(answer.body)}`);
    }
    return answer.body;
  }

  /** The stored aggregate itself: changing it changes what the routes read. */
  async function intentOf(paymentIntentId: string): Promise<PaymentIntent> {
    const read = await payments.getPaymentIntent({ tenantId: HARNESS_TENANT, paymentIntentId });
    return expectStatus(read, "getPaymentIntent") as PaymentIntent;
  }

  expectStatus(
    await payments.updateMerchantPaymentSettings({
      tenantId: HARNESS_TENANT,
      enabledMethods: ["stripe", "cod"],
    }),
    "updateMerchantPaymentSettings",
  );

  let checkouts = 0;
  /** A paid order of 1000 EGP linked to a captured payment. */
  async function paidOrder(
    method: "stripe" | "cod" = "stripe",
    {
      quantity = 1,
      shippingMinor = 0,
      item = { productId: "p-1" },
      unpaid = false,
    }: {
      quantity?: number;
      shippingMinor?: number;
      item?: { readonly productId: string; readonly variantRef?: string };
      /** Stops before any money is received. */
      unpaid?: boolean;
    } = {},
  ): Promise<{ readonly orderId: string; readonly paymentIntentId: string }> {
    checkouts += 1;
    const subtotalMinor = TOTAL_MINOR * quantity;
    const totalMinor = subtotalMinor + shippingMinor;
    const tenantId = HARNESS_TENANT;
    const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
    const created = await orders.createFromCheckout({
      tenantId,
      checkoutRef: over.prisma === undefined ? `checkout-${checkouts}` : idGenerator.generate(),
      customerRef: "customer-1",
      currency: "EGP",
      items: [{ ...item, name: "Toy", unitPriceAmountMinor: TOTAL_MINOR, quantity }],
      billingAddress: address,
      shippingAddress: address,
      totals: {
        subtotalMinor,
        taxMinor: 0,
        shippingMinor,
        discountMinor: 0,
        totalMinor,
      },
    });
    const { orderId } = expectStatus(created, "createFromCheckout") as { orderId: string };
    const opened = await payments.createIntentLifecycle({
      tenantId,
      orderRef: orderId,
      provider: method,
      amountMinor: totalMinor,
      currency: "EGP",
      allowStaffRecorded: false,
    });
    const { paymentIntentId } = expectStatus(opened, "createIntent") as { paymentIntentId: string };
    expectStatus(
      await orders.recordCheckoutPayment({ tenantId, orderId, paymentRef: paymentIntentId }),
      "recordCheckoutPayment",
    );
    if (unpaid) return { orderId, paymentIntentId };
    if (method === "cod") {
      const collected = { collectedAmountMinor: totalMinor, currency: "EGP" };
      expectStatus(
        await payments.confirmCodCollection({ tenantId, paymentIntentId, ...collected }),
        "confirmCodCollection",
      );
    } else {
      expectStatus(
        await payments.advance({ tenantId, paymentIntentId, toStatus: "processing" }),
        "advance",
      );
      expectStatus(
        await payments.authorize({
          tenantId,
          paymentIntentId,
          pspReference: `psp-${orderId}`,
          paymentMethodToken: "tok_visa",
          authorizedAmountMinor: totalMinor,
        }),
        "authorize",
      );
      expectStatus(await payments.captureLifecycle({ tenantId, paymentIntentId }), "capture");
    }
    expectStatus(
      await admin.orders.markOrderPaid(adminStaff, {
        tenantId,
        orderId,
        paymentRef: paymentIntentId,
      }),
      "markOrderPaid",
    );
    return { orderId, paymentIntentId };
  }

  /** Puts one refund on the payment as it would be stored now, and answers its id. */
  async function seedRefund(paymentIntentId: string, seed: SeededRefund): Promise<string> {
    const intent = await intentOf(paymentIntentId);
    const now = ms;
    const reservedAt = new Date(now - (seed.reservedAgoMs ?? seed.sentAgoMs ?? 0));
    // `Money` belongs to a package this app does not depend on: made through the intent's own class.
    const money = intent.amount.constructor as unknown as {
      create(amountMinor: number, currency: string): { readonly value: typeof intent.amount };
    };
    const amount = money.create(seed.amountMinor ?? TOTAL_MINOR, intent.amount.currency).value;
    const { refund } = intent.requestRefund(amount, idGenerator.generate(), reservedAt, seed.key);
    const refundId = refund.id.toString();
    if (seed.sentAgoMs !== undefined) intent.markSent(refundId, new Date(now - seed.sentAgoMs));
    if (seed.settled === "completed") {
      intent.completeRefund(refundId, idGenerator.generate(), new Date(now));
    }
    if (seed.settled === "failed") {
      intent.failRefund(refundId, idGenerator.generate(), new Date(now), "the provider refused");
    }
    return refundId;
  }

  /** The order's recorded refunds, as Orders stores them. */
  async function recordsOf(orderId: string): Promise<readonly { readonly amountMinor: number }[]> {
    const read = await orders.orderRefunds({ tenantId: HARNESS_TENANT, orderId });
    return expectStatus(read, "orderRefunds") as readonly { readonly amountMinor: number }[];
  }

  return {
    admin,
    orders,
    payments,
    provider,
    send,
    intentOf,
    paidOrder,
    seedRefund,
    recordsOf,
    advance: (by: number) => {
      ms += by;
    },
    close: () => app.close(),
  };
}

export type RefundHttpHarness = Awaited<ReturnType<typeof refundHttpHarness>>;
