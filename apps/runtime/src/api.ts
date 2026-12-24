import { createAdminHttpApi } from "@platform/admin";
import { PrismaAuditTrail } from "@platform/db";
import type { EmailConnectionVault } from "@platform/notifications";
import type { CarrierCredentialVault } from "@platform/shipping";
import { composePaymentProviderRegistrations } from "@platform/payments";
import { InMemoryObjectStorage, type ObjectStoragePort } from "@platform/media";
import {
  HashedPasswordAuthProvider,
  InMemoryTotpMfaProvider,
  PrismaPasswordCredentialStore,
  PrismaPasswordResetTokenStore,
  ScryptPasswordHasher,
  type MfaProviderResolver,
} from "@platform/security";
import { NodeDnsVerifier } from "@platform/tenancy";
import { logger } from "@platform/utils";
import { resolveApiExposure } from "./api-exposure";
import { resolveEmailWiring, staffInviteDelivery, storeEmailDelivery } from "./email-wiring";
import { loadRuntimeConfig, type RuntimeConfig } from "./config";
import {
  buildReturnsPaymentsPortAdapter,
  buildRuntimeCore,
  PrismaPaymentVerificationAdapter,
  PrismaRefundVerificationAdapter,
  type RuntimeCore,
} from "./composition";
import { startCredentialReseal } from "./credential-reseal";
import { buildTrackingCookieKeeper } from "./tracking/tracking-cookie-keeper";
import { buildLeadTrackingEmitter } from "./tracking/lead-tracking-wiring";
import { PrismaAttributionSnapshotStore } from "./tracking/prisma-attribution-snapshot-store";
import { buildTestEventSender } from "./tracking/test-event-wiring";
import { buildTrackingCollectWiring } from "./tracking/tracking-collect-enrichment";
import { buildTrackingEventSink } from "./tracking/tracking-event-sink";
import { startRuntimeTelemetry } from "./telemetry";

/**
 * C2-4: Security's default MFA provider (services/security/src/infrastructure/in-memory-auth-
 * adapters.ts) verifies against ONE hardcoded code — a reference/test stub, not proof of
 * possession. `buildRuntimeCore` now resolves a real `TotpMfaProvider` (RFC 6238) unconditionally
 * (`apps/runtime/src/composition.ts`); this guard takes the already-resolved resolver (mirroring
 * `assertProductionObjectStorageConfigured`'s shape) and fails closed outside `local` only while
 * the `totp` method still resolves to the in-memory stub — same present/absent convention as the
 * payment-provider and object-storage guards, not the appEnv-only shape this used to have before a
 * real provider existed. `local` gets a warning so the gap stays visible during development.
 */
export function assertProductionMfaConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  mfaProviders: MfaProviderResolver,
): void {
  if (!(mfaProviders.get("totp") instanceof InMemoryTotpMfaProvider)) return;
  if (appEnv === "local") {
    logger.warn("MFA is permissive: no production mfaProviders configured, APP_ENV=local");
  } else {
    throw new Error(
      "api: no production MfaProviderResolver is configured. The in-memory reference TOTP " +
        "provider (hardcoded validCode) must never answer MFA challenges outside APP_ENV=local " +
        "(C2-4). Pass mfaProviders in createAdminHttpApi's deps once a real provider exists.",
    );
  }
}

/**
 * Wave 1f (D31): two-step is mandatory (`STAFF_TWO_STEP=required`, the default). That is only real when the
 * sign-in code step exists — native staff sign-in (AUTH_MODE=native), the real TOTP provider and its
 * `MFA_TOTP_KEY`. Outside `local` the API refuses to boot with the rule on and no code step (it must never
 * silently become optional, nor lock everyone out); `local` gets a warning. With AUTH_MODE=ory staff sign
 * in through Ory, not through Morbeh's code step, so the rule does not apply there (a warning says so).
 */
export function assertProductionStaffTwoStepConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  input: {
    readonly staffTwoStep: RuntimeConfig["STAFF_TWO_STEP"];
    readonly authMode: RuntimeConfig["AUTH_MODE"];
    readonly mfaConfigured: boolean;
  },
): void {
  if (input.staffTwoStep !== "required") return;
  if (input.authMode !== "native") {
    logger.warn(
      "STAFF_TWO_STEP=required has no effect: AUTH_MODE is not native (Ory signs staff in)",
    );
    return;
  }
  if (input.mfaConfigured) return;
  if (appEnv === "local") {
    logger.warn(
      "STAFF_TWO_STEP=required is not enforced: no MFA_TOTP_KEY / real TOTP provider, APP_ENV=local",
    );
    return;
  }
  throw new Error(
    "STAFF_TWO_STEP=required needs MFA_TOTP_KEY and the TOTP provider. Two-step verification is " +
      "mandatory for every staff and merchant sign-in, so the code step must be available: set " +
      "MFA_TOTP_KEY (min 32 characters) — or set STAFF_TWO_STEP=optional on purpose.",
  );
}

/**
 * V-1 (closed by C2-2): services/payments previously wired `PaymentProvider` unconditionally to
 * the in-memory stub (`verifyWebhook()` always `true`), so the public `POST /payments/webhook`
 * route would have accepted any payload with no real signature check. `buildRuntimeCore` now
 * resolves a real `StripePaymentProvider` (`@platform/psp-stripe`) whenever `STRIPE_SECRET_KEY`/
 * `STRIPE_WEBHOOK_SECRET` are configured; this guard takes the already-resolved value (mirroring
 * `assertProductionObjectStorageConfigured`'s shape — a real code path now exists, so "configured"
 * vs "not" must be told apart, not just asserted always-missing) and fails closed outside `local`
 * while it is still absent. `local` gets a warning so the gap stays visible during development.
 * Extracted so it can be exercised directly in tests and collected by `startApi`'s aggregated
 * guard (G0-4) alongside the other four.
 */
export function assertProductionPaymentProviderConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  payments: Pick<
    RuntimeCore,
    "paymentProvider" | "providerRegistrations" | "paymentCredentialVault"
  >,
): void {
  const problems: string[] = [];
  // WP-13 / open registry: ONE loop over exactly the registrations `wirePayments` will compose (the
  // same `composePaymentProviderRegistrations`), so N providers are N checks and a provider added
  // tomorrow is checked without touching this function. Each rule reasons about a registration's
  // declared backing and capabilities, never its name.
  for (const registration of composePaymentProviderRegistrations(payments)) {
    // A stub answers without a real PSP behind it (its `verifyWebhook` accepts anything), so it
    // must never serve a request outside `local`. (V-1: the Stripe binding is the one that falls
    // back to a stub when unconfigured.)
    if (registration.backing !== "real") {
      problems.push(
        `no production PaymentProvider is configured for "${registration.key}". The in-memory stub ` +
          "provider (verifyWebhook always returns true) must never accept POST /payments/webhook " +
          "outside APP_ENV=local (V-1)." +
          (registration.configurationHint === undefined
            ? ""
            : ` ${registration.configurationHint}`),
      );
    }
    // A provider that needs each merchant's own credentials must not seal them with a stand-in that
    // is not encryption (`InMemoryPaymentCredentialVault` — base64 in a column). `buildRuntimeCore`
    // only ever composes such a provider together with a real vault, so this is a tripwire on that
    // invariant. (Absent is fine: `UpdateMerchantPaymentSettings` refuses to let a merchant enable a
    // method nothing real backs, and the resolver has no stub to fall back to — unavailable is a
    // refusal, never a silent downgrade.)
    if (
      registration.capabilities.requiresMerchantCredentials &&
      (payments.paymentCredentialVault === undefined ||
        payments.paymentCredentialVault.backing !== "real")
    ) {
      problems.push(
        `payment provider "${registration.key}" needs merchant credentials but is composed without a ` +
          "real payment credential vault: merchants' PSP secrets would not be encrypted at rest " +
          "(WP-13). Set PAYMENT_CREDENTIALS_KEK_REF.",
      );
    }
  }
  if (problems.length === 0) return;
  if (appEnv === "local") {
    for (const problem of problems) {
      logger.warn(`Payments provider guard (APP_ENV=local, not enforced): ${problem}`);
    }
  } else {
    throw new Error(`api: ${problems.join(" Also: ")}`);
  }
}

/**
 * Project 5 / Ruling 31: carriers are configured by a PAIR — `SHIPPING_CREDENTIALS_KEK_REF` (seals
 * merchants' keys) and `ADMIN_API_PUBLIC_URL` (where carriers post statuses). One without the other
 * either seals nothing or silently never follows statuses, so outside `local` it refuses boot; neither
 * set is fine (carriers simply unavailable). The in-memory vault is never acceptable outside `local`
 * (§8.1), and the webhook origin must be https (preflight F13). `local` only warns.
 */
export function assertProductionCarriersConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  carriers: {
    readonly kekConfigured: boolean;
    readonly webhookBaseConfigured: boolean;
    readonly webhookBaseUrl: string | undefined;
    readonly vault: CarrierCredentialVault | undefined;
  },
): void {
  const problems: string[] = [];
  if (carriers.kekConfigured !== carriers.webhookBaseConfigured) {
    problems.push(
      "carriers are half-configured: set both SHIPPING_CREDENTIALS_KEK_REF and ADMIN_API_PUBLIC_URL, or neither (Ruling 31)",
    );
  }
  if (carriers.vault?.backing === "stub") {
    problems.push(
      "the in-memory carrier credential vault must never seal merchants' carrier keys outside APP_ENV=local (§8.1). Set SHIPPING_CREDENTIALS_KEK_REF.",
    );
  }
  if (
    carriers.webhookBaseUrl !== undefined &&
    new URL(carriers.webhookBaseUrl).protocol !== "https:"
  ) {
    problems.push("ADMIN_API_PUBLIC_URL must use https outside local (preflight F13)");
  }
  if (problems.length === 0) return;
  if (appEnv === "local") {
    for (const problem of problems) {
      logger.warn(`Carriers guard (APP_ENV=local, not enforced): ${problem}`);
    }
  } else {
    throw new Error(`api: ${problems.join(" Also: ")}`);
  }
}

/** G0-4 (launch-readiness review) — runs a guard, swallowing its throw into a message string
 * instead of letting it propagate. Lets `startApi` run every guard unconditionally and report
 * every failure in one error, instead of stopping at whichever guard happens to be checked
 * first — see the aggregation call site in `startApi` for why this matters operationally. */
function collectGuardFailure(guard: () => void): string | undefined {
  try {
    guard();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * M2-3 (reshaped by WP-14): services/licensing wired PaymentsPort/FinanceLedgerPort unconditionally to
 * InMemoryPaymentsAdapter/InMemoryFinanceLedgerAdapter in every environment — collect() always
 * "succeeded" and no money moved, so a merchant could hold an active paid subscription while zero
 * money was collected. This guard used to assert "always missing", because no real adapter existed.
 * One now can (`PlatformBillingPaymentsAdapter`, Morbeh's OWN PSP account, composed by
 * `buildRuntimeCore` from `PLATFORM_BILLING_STRIPE_*`), so — exactly like
 * `assertProductionPaymentProviderConfigured` — "configured" must be told apart from "not". It takes the
 * already-resolved adapter and fails closed outside `local` when it is absent, OR present but not
 * `backing: "real"`: a stub that "collects" successfully must be impossible outside `local`.
 * `local` gets a warning so the gap stays visible.
 *
 * Deliberately NOT asserted here: the Finance-ledger settlement post (`FinanceLedgerPort`). It is a
 * best-effort mirror of an invoice that is already durably `paid`, no real adapter exists yet, and
 * demanding one would keep this guard failing forever — tracked as an open gap, not hidden.
 */
export function assertProductionLicensingBillingConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  billing: Pick<RuntimeCore, "platformBillingPayments"> &
    Partial<Pick<RuntimeCore, "platformBillingStoredMethod">>,
): void {
  const payments = billing.platformBillingPayments;
  const stored = billing.platformBillingStoredMethod;
  const problems: string[] = [];
  if (stored !== undefined) {
    // Saved-card billing (G-74 (1)) is real billing on its own: the card token is sealed with the
    // credential vault, so what must be real is that vault — a stub would "seal" it in the clear.
    if (stored.sealer.backing !== "real") {
      problems.push(
        "the stored-method billing token sealer is a stub: the merchant's card token would not be " +
          "encrypted at rest. It must never back billing outside APP_ENV=local.",
      );
    }
  } else if (payments === undefined) {
    problems.push(
      "no production Licensing billing payments adapter is configured. Morbeh's own PSP account is " +
        "not set: the in-memory stub (collect() always succeeds, no money moves) must never back " +
        "billing outside APP_ENV=local (M2-3). Set PLATFORM_BILLING_STRIPE_SECRET_KEY and " +
        "PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET (a dedicated billing endpoint, not the store's).",
    );
  } else if (payments.backing !== "real") {
    problems.push(
      "the Licensing billing payments adapter is not a real PSP-backed adapter (its backing is " +
        `"${payments.backing ?? "unknown"}"): a stub that "collects" without moving money must never ` +
        "back billing outside APP_ENV=local (M2-3).",
    );
  }
  if (problems.length === 0) return;
  if (appEnv === "local") {
    for (const problem of problems) {
      logger.warn(`Licensing billing guard (APP_ENV=local, not enforced): ${problem}`);
    }
  } else {
    throw new Error(`api: ${problems.join(" Also: ")}`);
  }
}

/**
 * M2-2: services/media wires `ObjectStoragePort` to `InMemoryObjectStorage` whenever no real
 * adapter is injected (services/media/src/infrastructure/object-storage-adapters.ts) — `exists()`
 * always returns `true` and `getDownloadUrl()` returns a URL template that has never pointed at
 * real storage, so every media asset's existence check and download link resolve through a stub
 * once Media's already-durable Postgres asset rows are browsed. `buildRuntimeCore` now resolves a
 * real `StorageServiceObjectStorage` whenever `S3_ENDPOINT`/`S3_ACCESS_KEY_ID`/
 * `S3_SECRET_ACCESS_KEY` are configured; this guard fails closed outside `local` if the resolved
 * adapter is still the in-memory stub, mirroring the MFA (C2-4) / PaymentProvider (V-1) /
 * Licensing (M2-3) guards above. Takes the already-resolved adapter (not just `appEnv`) because,
 * unlike those three, a real code path exists here — the guard must tell "configured" from "not".
 */
export function assertProductionObjectStorageConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  objectStorage: ObjectStoragePort,
): void {
  if (!(objectStorage instanceof InMemoryObjectStorage)) return;
  if (appEnv === "local") {
    logger.warn("Media object storage is permissive: no production S3 config, APP_ENV=local");
  } else {
    throw new Error(
      "api: no production object-storage adapter is configured for Media (M2-2). The in-memory " +
        "stub (exists() always true, getDownloadUrl() a URL template that never points at real " +
        "storage) must never back Media outside APP_ENV=local. Set S3_ENDPOINT, S3_ACCESS_KEY_ID, " +
        "and S3_SECRET_ACCESS_KEY to configure the real MinIO/S3 adapter.",
    );
  }
}

/**
 * Wave 2b2 (D48): a merchant's email key is sealed with `@platform/secrets`' envelope encryption under
 * `EMAIL_CREDENTIALS_KEK_REF`. The in-memory stub vault is NOT encryption, so it must never seal a
 * merchant's key outside `APP_ENV=local` (same rule as the carrier vault, §8.1). A missing vault
 * outside local is fine: saving a connection then answers 503 NOT_CONFIGURED and no customer mail is
 * sent. `local` only warns.
 */
export function assertProductionEmailVaultConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  vault: EmailConnectionVault | undefined,
): void {
  if (vault?.backing !== "stub") return;
  if (appEnv === "local") {
    logger.warn(
      "Email credentials guard (APP_ENV=local, not enforced): the in-memory email credential vault is in use",
    );
    return;
  }
  throw new Error(
    "api: the in-memory email credential vault must never seal merchants' email keys outside " +
      "APP_ENV=local (§8.1). Set EMAIL_CREDENTIALS_KEK_REF.",
  );
}

/**
 * T14.5 (dunning) — a merchant about to lose service to non-payment must be notified before it
 * happens. `buildDunningNotificationsConsumerRuntimes` (`consumers/dunning-notifications.consumers.ts`)
 * reacts to `licensing.subscription.{entered_grace,recovered_from_grace,dunning_exhausted}` by
 * opening a `Notification` row through `CreateNotification` — it deliberately never calls a provider
 * directly, the same "create and stop" scope `NotificationsOrdersPaidConsumer` already has, because
 * every provider in `services/notifications` is still an offline, environment-unaware in-memory stub
 * with no delivery path (that class's own doc comment; a pre-existing, separately tracked gap — see
 * the gap register). For an order confirmation that gap is a missed nicety; for dunning it is the one
 * message a merchant must receive before a grace period starts, or before losing service to
 * non-payment — a business-critical failure waiting to happen, not an acceptable placeholder.
 *
 * Unlike the `instanceof`-on-a-resolved-value guards above, this one is unconditional: nothing in
 * this codebase composes a real delivery path for a created Notification anywhere — no env var, no
 * adapter, no config branch (D4: "the user's choice", deliberately out of scope everywhere it has
 * come up before). It refuses to boot outside `local` until an operator (1) builds a real
 * `EmailProviderPort` (or other channel) adapter, (2) plumbs it through
 * `NotificationsWiringDeps`/`AdminWiringDeps`, and (3) has this file's call to `createAdminHttpApi`
 * pass it (deliberately omitted today — see the comment at that call site: "notifications is
 * deliberately absent here").
 */
export function assertProductionDunningNotificationsConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
): void {
  if (appEnv === "local") {
    logger.warn(
      "Dunning notifications are not deliverable: no real notification provider is composed " +
        "anywhere (APP_ENV=local, not enforced)",
    );
    return;
  }
  throw new Error(
    "api: dunning is enabled (T14.5) but no real notification delivery path exists. A merchant " +
      "entering the grace period, recovering mid-grace, or losing service to non-payment must be " +
      "notified before it happens; services/notifications' provider ports are permanent offline " +
      "stubs with no delivery path. This must never back dunning outside APP_ENV=local. Operator " +
      "steps: build a real EmailProviderPort (or other channel) adapter, wire it through " +
      "NotificationsWiringDeps/AdminWiringDeps, and pass it from this file's call to " +
      "createAdminHttpApi (deliberately omitted today).",
  );
}

/**
 * Stage 5 / Phase 3 (audit remediation plan, C-03): this guard originally covered 12 outbound
 * ports Orders/Checkout/Payments call to reach across context boundaries, all still offline
 * in-memory stubs. Tasks 9-13 wired real adapters over 8 of them (pricingValidation,
 * inventoryValidation, promotionValidation, inventoryPort, notifications, paymentPort,
 * ordersPort, paymentsNotifications), and Task 17a (C-2) wired a 9th, `orderCreation`, over
 * Orders' own `CreateOrderFromCheckout` — `wireAdmin` now wires each of those unconditionally by
 * default, so they no longer appear in `integrationPorts` below at all (re-listing one `undefined`
 * here would just re-stub a port that already has a real adapter and defeat this guard).
 * Plan 3C did the same for the last two checkout ports: `taxCalculation` (the shop's own tax
 * settings, with each line's `taxable` read from Catalog) and `shippingCalculation` (the shop's own
 * shipping zones and rates, with weights read from Catalog) are real adapters `wireAdmin` wires
 * whenever there is a database — and `startApi` below passes `realShippingAndTax: true` outright — so
 * the flat-10% tax and fixed 5/15 shipping stubs can no longer back a production checkout. Two ports
 * remain, for two different reasons:
 *   - `shippingPort` is also a genuinely missing capability, found during Phase 3 implementation:
 *     `services/shipping`'s shipment-creation flow requires `weightGrams` per package, and nothing
 *     in Catalog, Orders, or Fulfillment computes or stores a product/order weight anywhere —
 *     fabricating one would be the same class of silent-wrong-behavior defect this phase exists to
 *     remove.
 *   - `financePort` is different in kind: not a missing capability but a deliberate guard against
 *     a redundant write path — and as of Task 17b (C-2) part of that async path is wired, though
 *     narrower than it looks. Finance's `OrdersPaidConsumer` IS registered with the Kafka consumer
 *     fleet: `worker.ts` builds it through `buildOrdersPaidConsumerRuntimes`
 *     (`apps/runtime/src/consumers/orders-paid.consumers.ts`) on `orders.order.paid`. But an order
 *     only ever reaches that topic through `markPaid`/`completePayment`
 *     (`services/orders/src/domain/order.ts`), i.e. the LEGACY `PlaceOrder`/admin-mark-paid path
 *     (status `placed` → `paid`) or a full walk to `payment_received`. Orders created by the
 *     checkout flow this phase exists to build (`CreateOrderFromCheckout` →
 *     `Order.createFromCheckout`) start and stay at status `created`, raising only
 *     `OrderTransitioned(created→created)` — and the transition table admits only
 *     `created → confirmed | cancelled`, with nothing in this codebase driving that chain further.
 *     So today: a legacy placed-then-marked-paid order posts its revenue/receivable entry
 *     asynchronously; a CHECKOUT-created order posts nothing, because `orders.order.paid` never
 *     fires for it. This is an OPEN C-2 sub-gap, deliberately left visible rather than papered
 *     over: closing it needs a product decision about how payment capture integrates with checkout
 *     completion (`CheckoutSession` has no method to record a captured payment reference back onto
 *     itself — `generatePaymentIntentRequest()` is a one-way DTO export), and fabricating a
 *     `paymentRef` to force the transition would put wrong-but-plausible entries in Finance's
 *     ledger. Pinned by an integration test over the real composition:
 *     `apps/admin/src/http/cart-checkout-pricing-security.e2e.test.ts`.
 *     The pair this port actually shadows (`PaymentsCapturedConsumer`/`RefundsIssuedConsumer`,
 *     `services/finance/src/interfaces/finance-consumers.ts`, covering
 *     `payments.payment_intent.captured`/`.refunded`) is now registered too (WP-11, F-11 closed):
 *     `worker.ts` builds them through `buildFinanceSettlementConsumerRuntimes`
 *     (`apps/runtime/src/consumers/finance-settlement.consumers.ts`), wrapped for the atomic path
 *     exactly like `OrdersPaidConsumer` above (a ledger append is not idempotent by itself). A
 *     captured payment now posts its fee entry and an issued refund now posts its contra entry,
 *     asynchronously, the same way the paid-order revenue entry does. `financePort` stays unwired
 *     here regardless — Payments' own `FinancePort` remains a permanent no-op stub
 *     (`InMemoryFinanceAdapter`), by design: a synchronous adapter here would be a second,
 *     uncoordinated write path over the same ledger the consumer fleet writes to asynchronously.
 * This remains a single combined guard (not per-port ones) so a caller sees every still-stubbed
 * port in one error rather than discovering them one boot-failure at a time — same reasoning as
 * when this guard covered 12 ports, just narrower now.
 */
export interface IntegrationPorts {
  readonly [portName: string]: unknown;
}

export function assertProductionIntegrationPortsConfigured(
  appEnv: RuntimeConfig["APP_ENV"],
  ports: IntegrationPorts,
): void {
  const stubbed = Object.entries(ports)
    .filter(([, port]) => port === undefined)
    .map(([name]) => name);
  if (stubbed.length === 0) return;
  if (appEnv === "local") {
    logger.warn("integration ports are offline in-memory stubs, APP_ENV=local", { stubbed });
  } else {
    throw new Error(
      `api: ${stubbed.join(", ")} ${stubbed.length === 1 ? "is" : "are"} still offline in-memory ` +
        "stub(s) (C-03). shippingPort needs a " +
        "source of package weight/dimensions per product — services/shipping's shipment-creation " +
        "flow requires weightGrams per package and nothing in Catalog, Orders, or Fulfillment " +
        "computes or stores one. financePort is different in kind from shippingPort: it is not " +
        "a missing capability but a deliberate guard against a redundant write path, and that path " +
        "is now fully async and real (WP-11, F-11 closed). Finance's OrdersPaidConsumer, " +
        "PaymentsCapturedConsumer, and RefundsIssuedConsumer are ALL registered with the Kafka " +
        "consumer fleet (worker.ts, via buildOrdersPaidConsumerRuntimes and " +
        "buildFinanceSettlementConsumerRuntimes in apps/runtime/src/consumers/), so a paid order " +
        "posts its ledger revenue entry, a captured payment posts its fee entry, and an issued " +
        "refund posts its contra entry, all asynchronously. financePort stays unwired here " +
        "regardless, since a synchronous adapter would be a second, uncoordinated write path over " +
        "the same ledger the consumer fleet now writes. " +
        "Whichever of these remain listed above " +
        "must never back real money, shipping cost, or tax calculation outside " +
        "APP_ENV=local. Wire the real adapter once the underlying capability exists " +
        "(shippingPort), or pass it " +
        "explicitly in createAdminHttpApi's deps; leave financePort unwired unless deliberately " +
        "replacing the async consumer path.",
    );
  }
}

/**
 * API entrypoint (Sprint 2.9): the admin surface behind the full production pipeline —
 * JwtVerifier authentication, Keto-backed authorization (fail-closed outside local), Redis rate
 * limiting + idempotency, tenant-first resolution, health/ready/metrics/OpenAPI. gRPC binding
 * joins this process when the first internal caller (saga activities via api-clients, G-18)
 * exists — binding a port with zero callers would be decoration, not composition.
 *
 * G-39 (Runtime, partial close): `createAdminHttpApi` now passes `prisma`/`tenantId` through, so
 * every wired context with its own Prisma composition branch runs Prisma-backed here instead of
 * in-memory. M-4 (re-measured 2026-08-24 by grepping every context's own composition file — not
 * `wireAdmin` itself — for an `if (deps.prisma !== undefined)`-shaped branch, since receiving
 * `deps` and passing it through is not the same as branching on it): 37 of the 39 contexts
 * `wireAdmin` wires have their own such branch today. Only 2 wired contexts have none —
 * `analytics` (`wireAnalytics()`) and `platformConsole` (`wirePlatformConsole()`) — and that is
 * because neither takes a `deps` parameter at all, not because a branch was skipped. This does not
 * add a branch for those 2, only threads `prisma`/`tenantId` through what the other 37 already
 * have.
 *
 * Purchase Saga (Sprint A1 Task 5): also passes a real `paymentVerification` adapter, so the
 * admin backoffice `markOrderPaid` action is gated against an actually-captured payment instead
 * of accepting any non-empty string. The event-driven `PaymentCapturedConsumer` path (in
 * `worker.ts`) is untouched — it builds its own separate `MarkOrderPaid` instance and was already
 * trustworthy by construction.
 */
export async function startApi(config: RuntimeConfig, core?: RuntimeCore): Promise<void> {
  const runtime = core ?? buildRuntimeCore(config);
  // Plan 1C: Morbeh's OWN account: Resend when RESEND_API_KEY is set, else a logging sender. It backs
  // staff invitations and password reset only (D45); a store's customer mail never goes through it.
  const email = resolveEmailWiring(runtime.config);
  // Wave 2b2: a store's customer mail (templates, test sends, sign-up) goes ONLY through the store's own
  // email connection: the merchant's key, sealed under EMAIL_CREDENTIALS_KEK_REF.
  const storeEmail = storeEmailDelivery(config);

  // Stage 5 (C-03 partial): none of these 12 ports have a real adapter yet (Stage 6) — this object
  // is the single source of truth for both the guard below and the deps spread into
  // createAdminHttpApi further down, so the two can never drift apart. As Stage 6 lands real
  // adapters, each `undefined` here becomes a resolved adapter and the guard reflects it
  // automatically. Deliberately NOT annotated `: IntegrationPorts` — TS infers this literal's
  // precise per-key type (each `undefined` today, a resolved adapter type once Stage 6 lands one),
  // which is what lets the same object satisfy both the guard's index-signature parameter AND,
  // unmodified, the spread into createAdminHttpApi's precisely-typed deps further down. An
  // explicit `IntegrationPorts` annotation here would widen every property to `unknown` and break
  // that second use.
  const integrationPorts = {
    shippingPort: undefined,
    // paymentPort is deliberately absent here (Phase 3 Task 12b, C-3): `wireAdmin` now always
    // wires a real `OrdersPaymentAdapter` over Payments' own `createIntentLifecycle` ->
    // `captureLifecycle` chain by default — there is no offline stub left in production to guard
    // against, so listing it `undefined` here would just re-stub it and defeat the guard below.
    // inventoryPort is deliberately absent here (Phase 3 Task 12, C-3): `wireAdmin` now always
    // wires a real `OrdersInventoryAdapter` over Inventory's own `reserve` use case by default —
    // there is no offline stub left in production to guard against, so listing it `undefined` here
    // would just re-stub it and defeat the guard below.
    // notifications is deliberately absent here for the same reason (Phase 3 Task 12, C-3):
    // `wireAdmin` now always wires a real `OrdersNotificationAdapter` over Notifications' own
    // create -> queue -> send lifecycle by default.
    // pricingValidation is deliberately absent here (Phase 3 Task 9, C-3, closes H-1):
    // `wireAdmin` now always wires a real PricingValidationAdapter over Pricing's own
    // published-price data by default — there is no offline stub left in production to guard
    // against, so listing it `undefined` here would just re-stub it and defeat the guard below.
    // promotionValidation is deliberately absent here (Phase 3 Task 11, C-3): `wireAdmin` now
    // always wires a real PromotionValidationAdapter over Promotions' own EvaluatePromotions use
    // case by default — there is no offline stub left in production to guard against, so listing
    // it `undefined` here would just re-stub it and defeat the guard below.
    // taxCalculation / shippingCalculation are deliberately absent here (Plan 3C): `wireAdmin` wires
    // the shop's real tax-settings and shipping-zone adapters (`realShippingAndTax`), so the
    // flat-10% / fixed-5-and-15 stubs are unreachable in production — listing them `undefined` here
    // would just re-stub them and defeat the guard below.
    // ordersPort/paymentsNotifications are deliberately absent here (Phase 3 Task 13, C-3):
    // `wireAdmin` now always wires real `PaymentsOrdersAdapter`/`PaymentsNotificationAdapter`
    // adapters over Orders' `getOrder` / Notifications' create -> queue -> send lifecycle by
    // default — there is no offline stub left in production to guard against, so listing them
    // `undefined` here would just re-stub them and defeat the guard below.
    // financePort stays listed: Payments' own `financePort` fallback (`InMemoryFinanceAdapter`)
    // is intentionally NOT replaced with a real adapter — Finance's ledger is written from the
    // async event path (Task 17b registered `OrdersPaidConsumer` on `orders.order.paid`;
    // `PaymentsCapturedConsumer`/`RefundsIssuedConsumer` remain an unregistered follow-up), and a
    // synchronous `financePort` adapter here would open a second write path over that same ledger
    // and risk double-posting it. This is a documented no-op stub, not a gap Stage 6 needs to
    // close. (The unregistered pair IS a real gap — tracked in the guard's own text above, not
    // fixable by wiring this port.)
    financePort: undefined,
    // orderCreation is deliberately absent here (Task 17a, C-2): `wireAdmin` now always wires a
    // real `OrderCreationAdapter` over Orders' own `CreateOrderFromCheckout` by default — there is
    // no offline stub left in production to guard against, so listing it `undefined` here would
    // just re-stub it and defeat the guard below.
  };

  // G0-4 (launch-readiness review): these 5 guards used to run sequentially and throw
  // immediately, so a boot attempt outside `local` discovered exactly one missing production
  // dependency per attempt — fix MFA, reboot, discover PSP, fix, reboot, discover Licensing, and
  // so on. Every guard now always runs; every failure is collected and reported together, so a
  // single boot attempt on a fresh environment reveals everything still missing at once.
  const guardFailures = [
    collectGuardFailure(() => assertProductionMfaConfigured(config.APP_ENV, runtime.mfaProviders)),
    collectGuardFailure(() =>
      assertProductionStaffTwoStepConfigured(config.APP_ENV, {
        staffTwoStep: config.STAFF_TWO_STEP,
        authMode: config.AUTH_MODE,
        mfaConfigured: runtime.mfaConfigured,
      }),
    ),
    collectGuardFailure(() => assertProductionPaymentProviderConfigured(config.APP_ENV, runtime)),
    collectGuardFailure(() =>
      assertProductionCarriersConfigured(config.APP_ENV, {
        kekConfigured: config.SHIPPING_CREDENTIALS_KEK_REF !== undefined,
        webhookBaseConfigured: config.ADMIN_API_PUBLIC_URL !== undefined,
        webhookBaseUrl: config.ADMIN_API_PUBLIC_URL,
        vault: runtime.carrierCredentialVault,
      }),
    ),
    collectGuardFailure(() => assertProductionLicensingBillingConfigured(config.APP_ENV, runtime)),
    collectGuardFailure(() =>
      assertProductionObjectStorageConfigured(config.APP_ENV, runtime.objectStorage),
    ),
    collectGuardFailure(() =>
      assertProductionIntegrationPortsConfigured(config.APP_ENV, integrationPorts),
    ),
    collectGuardFailure(() =>
      assertProductionEmailVaultConfigured(config.APP_ENV, storeEmail.emailVault),
    ),
    collectGuardFailure(() => assertProductionDunningNotificationsConfigured(config.APP_ENV)),
  ].filter((message): message is string => message !== undefined);

  if (guardFailures.length > 0) {
    throw new Error(
      `api: refusing to boot outside APP_ENV=local — ${guardFailures.length} production guard` +
        `${guardFailures.length === 1 ? "" : "s"} failed:\n\n` +
        guardFailures.map((message, index) => `${index + 1}. ${message}`).join("\n\n"),
    );
  }

  // H-03: the shipped config enables OTEL_TRACES_ENABLED/OTEL_METRICS_ENABLED, but no entrypoint ever
  // called startRuntimeTelemetry — no trace or metric ever left the process. createTelemetry() is a
  // no-op when both flags are false (local/tests), so this is side-effect-free off the production path.
  // Started after the fail-closed guards above so a boot-time rejection never spins up telemetry.
  const telemetry = startRuntimeTelemetry(config, "api");

  const trackingCookieKeeper = buildTrackingCookieKeeper(runtime);
  const leadTracking = buildLeadTrackingEmitter(runtime);
  // P1-D8 / D9: collect-time enrichment and the store's excluded-address list (one service for the admin routes
  // and the collect route, so an edit applies at once).
  const trackingCollect = buildTrackingCollectWiring(runtime);
  const trackingTestEvents = buildTestEventSender({
    connections: runtime.adPlatformConnections,
    prisma: runtime.prisma,
    platformTenantId: runtime.platformTenantId,
    storefrontPublicUrl: runtime.config.STOREFRONT_PUBLIC_URL,
    clock: runtime.clock,
    logger: runtime.logger,
  });
  const app = await createAdminHttpApi({
    ...integrationPorts,
    // Plan 3C: the shop's own shipping zones/rates and tax settings back the checkout, never the
    // offline stubs (also the default whenever `prisma` is present — stated here so it cannot drift).
    realShippingAndTax: true,
    mfaProviders: runtime.mfaProviders,
    mfaConfigured: runtime.mfaConfigured,
    staffTwoStepRequired: runtime.staffTwoStepRequired,
    serializer: runtime.serializer,
    idGenerator: runtime.idGenerator,
    clock: runtime.clock,
    accessControl: runtime.accessControl,
    authenticator: runtime.authenticator,
    rateLimiter: runtime.rateLimiter,
    leadEmissionLedger: runtime.leadEmissionLedger,
    // P2-D9: a saved lead is sent as a server `form_submitted` event through the outbox (the worker's sweeper re-sends
    // any that could not be). Only while tracking ingest is on, like every other tracking write.
    ...(leadTracking === null ? {} : { leadTracking }),
    idempotencyKeys: runtime.idempotencyKeys,
    responseCache: runtime.redis.cache,
    health: runtime.health,
    metrics: runtime.metrics,
    prisma: runtime.prisma,
    carrierRegistrations: runtime.carrierRegistrations,
    carrierCredentialVault: runtime.carrierCredentialVault,
    distributedLock: runtime.distributedLock,
    // Plan 1B-1: passwords in Postgres (scrypt, tenant-scoped, lockout) instead of process memory.
    passwordAuthProvider: new HashedPasswordAuthProvider({
      store: new PrismaPasswordCredentialStore(runtime.prisma),
      hasher: new ScryptPasswordHasher(),
      clock: runtime.clock,
    }),
    // T10.4: `multi` swaps the pinned resolver for the claim → header chain and runs the boot
    // assertion inside createAdminHttpApi. `tenantId` below is still passed because the tenancy
    // context (ADR-0014 8f) alone stays pinned to it; its routes reject every other tenant.
    // Plan 1B-2: native staff sign-in (present only when AUTH_MODE=native) and the one-time first owner.
    ...(runtime.staffTokenIssuer === undefined
      ? {}
      : { staffTokenIssuer: runtime.staffTokenIssuer }),
    staffTokenTtlSeconds: runtime.config.STAFF_TOKEN_TTL_SECONDS,
    // Wave 3b-1b-2: read once at boot (a change needs a redeploy of runtime-api).
    partialFulfillmentEnabled: runtime.config.PARTIAL_FULFILLMENT_ENABLED,
    ...(runtime.config.BOOTSTRAP_OWNER_EMAIL === undefined ||
    runtime.config.BOOTSTRAP_OWNER_PASSWORD === undefined
      ? {}
      : {
          bootstrapOwner: {
            email: runtime.config.BOOTSTRAP_OWNER_EMAIL,
            password: runtime.config.BOOTSTRAP_OWNER_PASSWORD,
          },
        }),
    tenantMode: runtime.config.TENANT_MODE,
    tenantId: runtime.config.TENANT_DEFAULT_ID,
    // Tracking P1-D3: the storefront-signed capture route. The secret is optional on purpose: absent ⇒
    // the route answers 503 NOT_CONFIGURED and the storefront sends nothing. The sink is the outbox
    // under EVENT_TRANSPORT=postgres and the broker under kafka (P1-D1).
    trackingEventSink: buildTrackingEventSink(runtime),
    // P1-D6 Cookie Keeper: reads the visitor profile, so it exists only while tracking ingest (which writes it) is on.
    ...(trackingCookieKeeper === null ? {} : { trackingCookieKeeper }),
    ...(trackingCollect.enricher === undefined
      ? {}
      : { trackingEnricher: trackingCollect.enricher }),
    trackingBlocklist: trackingCollect.blockedIps,
    trackingBlockedIps: trackingCollect.blockedIps,
    trackingSettings: trackingCollect.settings,
    // P2-D8: only where the tracking tables exist (the same switch as the ingest and the retention pass).
    ...(runtime.config.TRACKING_INGEST_ENABLED
      ? { trackingAttributionSnapshots: new PrismaAttributionSnapshotStore(runtime.prisma) }
      : {}),
    ...(runtime.config.TRACKING_EDGE_SECRET === undefined
      ? {}
      : { trackingEdgeSecret: runtime.config.TRACKING_EDGE_SECRET }),
    // Collect's own per-shop rate limit; page views never use the shared public bucket that shopping uses.
    trackingCollectRateLimitPerMinute: runtime.config.TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE,
    ...(runtime.config.PLATFORM_STORE_DOMAIN === undefined
      ? {}
      : { platformStoreDomain: runtime.config.PLATFORM_STORE_DOMAIN }),
    ...(runtime.config.DEFAULT_PLAN_KEY === undefined
      ? {}
      : { defaultPlanKey: runtime.config.DEFAULT_PLAN_KEY }),
    ...(runtime.config.STOREFRONT_CNAME_TARGET === undefined
      ? {}
      : {
          dnsVerifier: new NodeDnsVerifier({
            cnameTarget: runtime.config.STOREFRONT_CNAME_TARGET,
            ipv4Targets: runtime.config.STOREFRONT_IPV4,
          }),
          // The same values, shown on the Domains screen, so its instructions match the check.
          storefrontDnsTarget: {
            cname: runtime.config.STOREFRONT_CNAME_TARGET,
            ipv4: runtime.config.STOREFRONT_IPV4,
          },
        }),
    paymentVerification: new PrismaPaymentVerificationAdapter(runtime.prisma),
    // Phase A.2 (F-04 closure): gates Returns' DecideResolution refund amount against the
    // refundable ceiling derived from Payments' own charges/refunds ledger — same wiring
    // convention as paymentVerification above (mirrors PrismaPaymentVerificationAdapter).
    refundVerification: new PrismaRefundVerificationAdapter(runtime.prisma, runtime.clock),
    // Phase A.3 (refund execution closure): the actual write side effect of an approved Returns
    // refund — bridges to Payments' own real `RefundPaymentLifecycle`, same wiring convention as
    // refundVerification above (present ⇒ real adapter; absent ⇒ Returns' own no-op stub, unchanged
    // for tests/local composition that don't pass it).
    paymentsPort: buildReturnsPaymentsPortAdapter(runtime),
    objectStorage: runtime.objectStorage,
    ...(runtime.config.MEDIA_PUBLIC_BASE_URL === undefined
      ? {}
      : { publicMediaBaseUrl: runtime.config.MEDIA_PUBLIC_BASE_URL }),
    paymentProvider: runtime.paymentProvider,
    // WP-13: registered providers (Paymob today; each built per request from the tenant's own
    // sealed credentials) and the vault that seals them. Neither is a process-wide provider.
    providerRegistrations: runtime.providerRegistrations,
    paymentCredentialVault: runtime.paymentCredentialVault,
    // Lead Site Part D1: the envelope vault merchants' ad platform tokens are sealed with. Passed explicitly
    // (absent when AD_PLATFORM_CREDENTIALS_KEK_REF is unset ⇒ the admin API refuses to store a token).
    ...(runtime.adPlatformCredentialVault === undefined
      ? {}
      : { adPlatformCredentialVault: runtime.adPlatformCredentialVault }),
    // Lead Site Part D1 (Task 4): saving a connection re-syncs the shop's tracking destinations. Passed
    // explicitly, like the vault; present exactly when the vault is.
    ...(runtime.adPlatformDeliverySync === undefined
      ? {}
      : { adPlatformDeliverySync: runtime.adPlatformDeliverySync }),
    // P2-D11: "send a test event" (Settings > Ad platforms). Present exactly when the connection reader is.
    ...(trackingTestEvents === undefined ? {} : { adPlatformTestEvents: trackingTestEvents }),
    // WP-14 T14.4: Licensing's REAL collection, through Morbeh's own PSP account. Absent ⇒ Licensing
    // keeps its in-memory stub, which assertProductionLicensingBillingConfigured refuses outside local.
    ...(runtime.platformBillingPayments === undefined
      ? {}
      : { payments: runtime.platformBillingPayments }),
    // G-74 (1): charging a merchant's SAVED card off-session on Morbeh's own Paymob account. When
    // present it takes precedence over `payments` above inside Licensing (only it can complete).
    ...(runtime.platformBillingStoredMethod === undefined
      ? {}
      : { storedMethodBilling: runtime.platformBillingStoredMethod }),
    // H-02: every authorization decision on every admin action was recorded to a process-local,
    // never-pruned in-memory array (destroyed on restart, unbounded growth against the container
    // memory limit). The durable adapter, the `platform.audit_events` table, and the 7-year-retention
    // `platform.audit.entry_recorded.v1` topic all already existed — only this wiring was missing.
    auditTrail: new PrismaAuditTrail(runtime.prisma, runtime.idGenerator),
    // Plan 1C: staff forgot-password. The reset link is built from ADMIN_PUBLIC_URL; without it the
    // request endpoint still answers 202 and sends nothing.
    emailSender: email.emailSender,
    // Wave 2b2 (D45-D48): each store's customer mail goes through ITS OWN email account. The vault seals
    // the merchant's key; absent (no KEK outside local) ⇒ saving a connection is 503 NOT_CONFIGURED.
    ...storeEmail,
    // Wave 1d: staff invitations go only through a REAL delivery (Resend) and need ADMIN_PUBLIC_URL;
    // otherwise inviting answers 503 NOT_CONFIGURED before anything is written.
    ...staffInviteDelivery(email, runtime.config),
    ...(runtime.config.ADMIN_PUBLIC_URL === undefined
      ? {}
      : { adminPublicUrl: runtime.config.ADMIN_PUBLIC_URL }),
    passwordResetTokens: new PrismaPasswordResetTokenStore(runtime.prisma),
    storefrontPublicUrl: config.STOREFRONT_PUBLIC_URL,
    // H-04 (audit): /docs, /openapi.json, and /readyz's full dependency-error detail are verified
    // publicly reachable, unauthenticated, on a hosted deployment — the composition root (here,
    // not the transport) is what actually knows whether this process is `local` dev or a
    // deployed/staging/production one, so it — not a transport-level default — makes the call.
    // G-82: `APP_ENV === "local"` was also the only value a deployment could boot with, so a public
    // domain exposed all of this. See resolveApiExposure.
    ...resolveApiExposure(config, process.env["NODE_ENV"]),
  });
  // API_LISTEN_HOST defaults to "0.0.0.0" so the API boots on a host without IPv6. Railway private
  // networking resolves runtime-api.railway.internal to IPv6 only on legacy environments, so set it to
  // "::" there (dual-stack on Linux). A listen failure (EADDRINUSE, EAFNOSUPPORT, ...) rejects as before.
  await app.listen({ port: config.PORT, host: config.API_LISTEN_HOST });
  logger.info("api listening", {
    port: config.PORT,
    host: config.API_LISTEN_HOST,
    env: config.APP_ENV,
  });

  // O15: while a *_KEK_REF_PREVIOUS is set, re-wrap the stored credentials under the current key in the
  // background (single replica, counts-only log). Never awaited: boot and traffic do not wait for it.
  void startCredentialReseal({
    plan: runtime.credentialReseal,
    prisma: runtime.prisma,
    health: runtime.health,
    logger,
  });

  const shutdown = async (): Promise<void> => {
    logger.info("api shutting down");
    await app.close();
    await runtime.redis.disconnect();
    await runtime.prisma.$disconnect();
    await telemetry.shutdown();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

if (process.argv[1]?.endsWith("api.ts") || process.argv[1]?.endsWith("api.js")) {
  startApi(loadRuntimeConfig()).catch((error: unknown) => {
    logger.error("api failed to start", { error: String(error) });
    process.exitCode = 1;
  });
}
