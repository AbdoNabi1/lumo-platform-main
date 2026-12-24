import type {
  AccessControl,
  Authenticator,
  Clock,
  IdGenerator,
  PaymentProvider,
} from "@platform/contracts";
import { SystemClock } from "@platform/clock";
import {
  createPrismaClient,
  PrismaDeadLetterStore,
  PrismaOutboxStore,
  PrismaProcessedEventStore,
  PrismaUnitOfWork,
  runReadScoped,
  type Database,
} from "@platform/db";
import { JsonEventSerializer, type EventSerializer } from "@platform/domain-events";
import { HealthRegistry } from "@platform/health";
import { CryptoIdGenerator } from "@platform/id";
import {
  createKafkaClient,
  DeadLetterPublisher,
  KafkaConsumerRuntime,
  KafkaMessageProducer,
  type Kafka,
} from "@platform/kafka";
import {
  InMemoryObjectStorage,
  StorageServiceObjectStorage,
  type ObjectStoragePort,
} from "@platform/media";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import {
  MarkOrderPaid,
  OrderEventTranslator,
  PaymentCapturedConsumer,
  PrismaOrderRepository,
  type PaymentCapturedPayload,
  type PaymentVerificationPort,
} from "@platform/orders";
import {
  EnvelopePaymentCredentialVault,
  PrismaPaymentSealedCredentialStore,
  wirePayments,
  refundHoldsCapacity,
  type PaymentController,
  type PaymentCredentialVault,
  type ProviderRegistration,
} from "@platform/payments";
import {
  EnvelopeCredentialVault,
  connectionsForDelivery,
  wireAdPlatforms,
  type ConnectionsForDelivery,
  type CredentialVaultPort,
  type DeliverySyncPort,
} from "@platform/ad-platforms";
import { paymobRegistration } from "./paymob-registration";
import { StripePaymentProvider } from "@platform/psp-stripe";
import {
  PlatformBillingPaymentsAdapter,
  PrismaBillingSealedCredentialStore,
  wireLicensing,
  type PaymentsPort,
  type StoredMethodBillingDeps,
  type WiredLicensing,
} from "@platform/licensing";
import { buildPlatformBillingStoredMethod } from "./platform-billing-stored-method";
import {
  NodeCrypto,
  TotpMfaProvider,
  MapMfaProviderResolver,
  type MfaProviderResolver,
} from "@platform/security";
import type {
  PaymentsPort as ReturnsPaymentsPort,
  RefundRequestResult,
  RefundVerificationPort,
  ReturnRefundAttempts,
} from "@platform/returns";
import { returnRefundAttempts } from "./return-refund-attempts";
import {
  createRedis,
  RedisClaimLedger,
  RedisDistributedLock,
  RedisIdempotencyKeyStore,
  RedisRateLimiter,
  type RedisHandle,
} from "@platform/redis";
import {
  CachedAccessControl,
  JwtVerifier,
  KetoAccessControl,
  NativeTokenIssuer,
  RoleTableAccessControl,
  loadSigningKey,
  localKeyResolver,
} from "@platform/auth";
import { EnvelopeCipher, KeyAliasRegistry, createSecretProvider } from "@platform/secrets";
import { BostaCityDirectory } from "@platform/carrier-bosta";
import {
  EnvelopeCarrierCredentialVault,
  PrismaShippingSealedCredentialStore,
  type CarrierCredentialVault,
  type CarrierRegistration,
} from "@platform/shipping";
import type { CredentialResealPlan } from "./credential-reseal";
import { bostaRegistration, bostaWebhookUrl } from "./bosta-registration";
import { createS3Client, S3StorageService } from "@platform/storage";
import { logger, type Logger } from "@platform/utils";
import type { RuntimeConfig } from "./config";
import { RuntimeMetrics } from "./metrics";
import { createOryFetch, isOryNetworkApiKey } from "./ory-fetch";
import { TrackingIngestHandler, type TrackingCapturedPayload } from "./tracking/tracking-ingest";
import { AdPlatformDeliverySync, type SiteType } from "./tracking/ad-platform-destinations";
import { loadTrackingRegistry, PrismaTrackingRegistryStore } from "./tracking/tracking-registry";
import {
  TrackingRegistryHandle,
  TrackingRegistryWatcher,
} from "./tracking/tracking-registry-handle";
import { TenantRuntimes } from "./tracking/tenant-runtimes";
import { wireTrackingRuntime, type TrackingRuntime } from "./tracking/wire-tracking-runtime";
import {
  RETRY_ENTRY_TIMEOUT_MS,
  RETRY_SWEEP_BATCH,
  RETRY_SWEEP_BUDGET_MS,
  RETRY_SWEEP_LEASE_MS,
} from "./delivery-retry-bounds";
import { PrismaDeliveryRetryQueue } from "./tracking/prisma-delivery-retry-queue";
import { PrismaAttributionSnapshotStore } from "./tracking/prisma-attribution-snapshot-store";
import { PrismaEventNetworkRedaction } from "./tracking/prisma-event-network-redaction";
import { PrismaTrackingProfileStore } from "./tracking/prisma-tracking-profile-store";
import { PrismaTrackingStoreSettingsStore } from "./tracking/prisma-tracking-store-settings";
import { prismaStoreCallingCodeOf } from "./tracking/prisma-store-calling-code";
import {
  runTrackingRetention,
  sweepDeliveryRetries,
  TrackingSettingsService,
  type RetrySweepReport,
  type TrackingRetentionReport,
} from "@platform/tracking";

/**
 * The production composition root (Sprint 2.9, D-050). EVERY dependency is wired here — no
 * application code instantiates infrastructure. All clients are lazy (Prisma/Redis/Kafka
 * connect on first use), so building the graph is side-effect-free and testable without Docker;
 * `connect`/`start` happens only in the entrypoints.
 *
 * Secure defaults: authentication REQUIRES a configured JWKS issuer (no fake identity, per
 * Sprint 2.7); authorization outside `local` REQUIRES Keto — a missing authorization backend
 * fails composition, never falls open.
 */
export interface RuntimeCore {
  readonly config: RuntimeConfig;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
  readonly prisma: Database;
  readonly redis: RedisHandle;
  readonly kafka: Kafka;
  readonly serializer: EventSerializer;
  readonly authenticator: Authenticator;
  readonly accessControl: AccessControl;
  /** Plan 1B-2: the platform's own staff token issuer. Present only when AUTH_MODE=native. */
  readonly staffTokenIssuer?: NativeTokenIssuer;
  readonly rateLimiter: RedisRateLimiter;
  /** Lead Site Part C: the once-per-session lead claim store (`SET NX EX`), handed to the admin API. */
  readonly leadEmissionLedger: RedisClaimLedger;
  readonly idempotencyKeys: RedisIdempotencyKeyStore;
  readonly distributedLock: RedisDistributedLock;
  readonly health: HealthRegistry;
  /**
   * Process-wide metrics registry (F5 / G-19). ONE instance per process, shared by every consumption
   * point: the Kafka consumer runtime (`MessagingMetrics`), the HTTP transport (`HttpMetricsSink`),
   * and the readiness reports that drive `runtime_ready`/`runtime_dependency_up`. Held here rather
   * than constructed per-entrypoint so a single `/metrics` exposition covers the whole process.
   */
  readonly metrics: RuntimeMetrics;
  /**
   * Media's outbound object-storage seam (M2-2). Real `StorageServiceObjectStorage` (wrapping
   * `@platform/storage`'s S3-compatible client, scoped to `S3_BUCKET_MEDIA`) when `S3_ENDPOINT` +
   * credentials are configured; `InMemoryObjectStorage` otherwise, unchanged from before this field
   * existed. `apps/runtime/src/api.ts` refuses to boot outside `local` while this is still the
   * in-memory stub.
   */
  readonly objectStorage: ObjectStoragePort;
  /**
   * Production PSP adapter (C2-2). Present ⇒ `StripePaymentProvider` (real Stripe REST calls),
   * built whenever `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` are both configured; `undefined` ⇒
   * `wirePayments` falls back to its own `InMemoryPaymentProvider` default, unchanged from before
   * this field existed. `apps/runtime/src/api.ts` refuses to boot outside `local` while absent.
   */
  readonly paymentProvider: PaymentProvider | undefined;
  /**
   * The payment providers registered from outside `services/payments` (which ships Stripe's binding
   * and cash on delivery itself) — the whole of "adding a provider": a key, declared capabilities
   * and a factory, registered once here at composition time (ADR-0014). Today that is Paymob
   * (`@platform/psp-paymob`), present only when `PAYMENT_CREDENTIALS_KEK_REF` is configured — and
   * then together with the real envelope vault their credentials are sealed with — otherwise it is
   * simply not registered: unavailable, never stubbed. A registration holds no merchant credential;
   * its factory receives one per call.
   */
  readonly providerRegistrations: readonly ProviderRegistration[];
  readonly paymentCredentialVault: PaymentCredentialVault | undefined;
  /**
   * Shipping carriers (Project 5): Bosta, present only when BOTH `SHIPPING_CREDENTIALS_KEK_REF` and
   * `ADMIN_API_PUBLIC_URL` are set (Ruling 31) — otherwise `[]` and no vault. The vault is sealed under
   * its own KEK, never `PAYMENT_CREDENTIALS_KEK_REF`. `api.ts` refuses a half-configured pair.
   */
  readonly carrierRegistrations: readonly CarrierRegistration[];
  readonly carrierCredentialVault: CarrierCredentialVault | undefined;
  /**
   * O15 rotation: what the one-shot background re-seal walks. Present only while a
   * `PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS` and/or `SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS` is set
   * (payments also covers Morbeh's billing card tokens, which share the payments key); `undefined`
   * otherwise. `api.ts` starts it once the server is listening.
   */
  readonly credentialReseal: CredentialResealPlan | undefined;
  /**
   * Lead Site Part D1: the REAL envelope vault the merchants' ad platform tokens are sealed with, built only
   * when `AD_PLATFORM_CREDENTIALS_KEK_REF` is configured. Absent ⇒ the admin API saves public ids but answers
   * 503 to a token (never a stub next to a real database).
   */
  readonly adPlatformCredentialVault?: CredentialVaultPort;
  /**
   * Lead Site Part D1 (Task 4): the delivery-side read of the sealed connections (live connections, opened
   * secrets), built over the SAME tables with the SAME real vault — only when the vault is configured. The
   * tracking runtime resolves `conn://` credentials through it.
   */
  readonly adPlatformConnections?: ConnectionsForDelivery;
  /**
   * Lead Site Part D1 (Task 4): re-syncs a shop's tracking destinations after a connection is saved. Handed to
   * the admin API (`adPlatformDeliverySync`) so saving a connection reaches the registry.
   */
  readonly adPlatformDeliverySync?: DeliverySyncPort;
  /**
   * WP-14 T14.4: Licensing's REAL `PaymentsPort` — Morbeh charging a merchant through MORBEH'S OWN
   * PSP account (`PLATFORM_BILLING_STRIPE_*`), as a caller of the same `PaymentProvider` port
   * (`buildPlatformBillingPayments`). `undefined` ⇒ not configured: Licensing then keeps its
   * always-succeeds in-memory stub, which `assertProductionLicensingBillingConfigured` refuses
   * outside `local`. Holds no tenant and no merchant credential, and is built from nothing the
   * per-tenant resolvers use.
   */
  readonly platformBillingPayments: PaymentsPort | undefined;
  /**
   * G-74 (1): Morbeh charging a merchant's SAVED card off-session on MORBEH'S OWN Paymob account
   * (`PLATFORM_BILLING_PAYMOB_*`) — the only path that can actually collect a renewal, since the
   * on-session `platformBillingPayments` can never complete without a payer. `undefined` ⇒ not
   * configured. Holds no merchant credential; the card token it stores is sealed with the real vault.
   */
  readonly platformBillingStoredMethod: StoredMethodBillingDeps | undefined;
  /**
   * T14.5/G-74 (7): Licensing's own composition root, wired independently of `apps/admin`'s (same
   * shared `prisma` client, separate object graph — the same duplication `platformBillingPayments`
   * above already accepts, since the scheduler/worker processes never go through
   * `createAdminHttpApi`). The renewal-billing and dunning-retry scheduler jobs (`scheduler.ts`) call
   * `licensing.licensing` (the `LicensingController`, so the platform-only guard applies to a
   * scheduled job exactly like an HTTP caller) and read `licensing.subscriptions` directly for the
   * due-subscription sweep.
   */
  readonly licensing: WiredLicensing;
  /**
   * The ADR-0014 platform-operator tenant scope every Licensing call in this process uses — always a
   * concrete id (never the merchant's own `tenantRef`), same value under `single` and `multi`
   * (`apps/admin`'s `deploymentScope` computes the same thing for the HTTP surface).
   */
  readonly platformTenantId: string;
  /**
   * Production MFA provider resolver (C2-4). Real RFC 6238 `TotpMfaProvider` over `NodeCrypto`,
   * built unconditionally — unlike `objectStorage`/`paymentProvider`, this needs no external
   * account/credentials to be "real," only a `CryptoPort`, which is always available.
   * `apps/runtime/src/api.ts` refuses to boot outside `local` only while the resolved `totp`
   * provider is still the in-memory reference stub, which this composition never produces.
   */
  readonly mfaProviders: MfaProviderResolver;
  /**
   * Wave 1e: two-step verification can really be set up and used. The totp provider is the real
   * `TotpMfaProvider` AND `MFA_TOTP_KEY` is set (without a key secrets would sit under the legacy
   * constant key). Threaded into the admin wiring: gates starting a setup and, with the token
   * issuer, the sign-in code step.
   */
  readonly mfaConfigured: boolean;
  /**
   * Wave 1f: `STAFF_TWO_STEP=required`. Threaded into the admin wiring, which enforces it only when the
   * code step is available (`staffTokenIssuer` + `mfaConfigured`).
   */
  readonly staffTwoStepRequired: boolean;
}

/** Wave 1e: true only for the real TOTP provider together with its encryption key. */
export function isMfaConfigured(
  mfaProviders: MfaProviderResolver,
  config: Pick<RuntimeConfig, "MFA_TOTP_KEY">,
): boolean {
  return mfaProviders.get("totp") instanceof TotpMfaProvider && config.MFA_TOTP_KEY !== undefined;
}

export function buildRuntimeCore(config: RuntimeConfig): RuntimeCore {
  // T10.4: TENANT_MODE=multi no longer fails here. What holds instead — and where it is enforced:
  //  - API: createAdminHttpApi resolves the tenant per request (verified claim, then header; an
  //    unresolved tenant is rejected, never defaulted) and, under multi, runs assertMultiTenantReady
  //    (apps/admin/src/tenant-mode-guard.ts): a behavioural probe of the resolver chain plus a scan
  //    of the composed graph for any construction-time tenant. The one recorded exception is
  //    services/tenancy (ADR-0014 8f), whose routes are pinned to TENANT_DEFAULT_ID and 403 every
  //    other tenant.
  //  - Worker: its event consumers route by the envelope's required tenantId (G-64), so nothing in
  //    the consumer path is pinned. startWorker still runs assertWorkerTenantModeSupported, which
  //    refuses multi for whatever is genuinely single-tenant (tenant-mode-guard.ts). This function
  //    is shared by both processes and no longer decides for them.
  // Multi mode is POSSIBLE. The T10.5 adversarial isolation suites exist
  // (apps/admin/src/http/tenant-isolation.e2e.test.ts, and merchant-onboarding-isolation.e2e.test.ts
  // for two self-signed-up stores). It is still not to be ENABLED anywhere until the roadmap's remaining
  // blockers close: the legacy storage-key count and T10.7 class B.
  const clock = new SystemClock();
  const idGenerator = new CryptoIdGenerator();
  // Phase A.13 (Task 1/2): previously an unsafe `as` cast supplied only `url`/`logQueries` — the real
  // production entrypoint's PrismaClient never received `poolMax`/`connectTimeoutMs`, so
  // `buildDatasourceUrl` (packages/db/src/client.ts) would have serialized `connection_limit=undefined`
  // (the literal string) onto the datasource URL as soon as it started consuming those fields. The
  // object below now structurally satisfies `DatabaseConfig` — no cast needed.
  const prisma = createPrismaClient({
    url: config.DATABASE_URL,
    poolMax: config.DATABASE_POOL_MAX,
    connectTimeoutMs: config.DATABASE_CONNECT_TIMEOUT_MS,
    statementTimeoutMs: config.DATABASE_STATEMENT_TIMEOUT_MS,
    logQueries: false,
  });
  const redis = createRedis({
    url: config.REDIS_URL,
    keyPrefix: config.REDIS_KEY_PREFIX,
  });
  const kafka = createKafkaClient({
    brokers: config.KAFKA_BROKERS.split(","),
    clientId: config.KAFKA_CLIENT_ID,
  });

  // JSON envelope serializer: byte-compatible with everything written so far; the Apicurio
  // Avro/Protobuf serializer replaces it behind the same contract in the schema-registry sprint.
  // WP-17 (Morbeh F-14): this was `InMemoryEventSerializer` from `@platform/domain-events/testing`
  // — a test-only double ("never import it from production code", per its own doc comment) —
  // imported into the production composition root unconditionally, with no boot-refusal guard.
  // `JsonEventSerializer` is byte-identical (same `contentType`, same JSON encode/decode) but is
  // the package's actual production export, not a test double.
  const serializer: EventSerializer = new JsonEventSerializer();

  let authenticator: Authenticator;
  let accessControl: AccessControl;
  let staffTokenIssuer: NativeTokenIssuer | undefined;
  if (config.AUTH_MODE === "native") {
    if (config.AUTH_SIGNING_KEY === undefined || config.AUTH_ISSUER_URL === undefined) {
      throw new Error("AUTH_MODE=native requires AUTH_SIGNING_KEY + AUTH_ISSUER_URL (Plan 1B-2).");
    }
    staffTokenIssuer = new NativeTokenIssuer({
      privateKey: loadSigningKey(config.AUTH_SIGNING_KEY),
      issuer: config.AUTH_ISSUER_URL,
      audience: config.AUTH_AUDIENCE,
      ttlSeconds: config.STAFF_TOKEN_TTL_SECONDS,
    });
    // buildRuntimeCore is synchronous: resolve the local JWKS lazily, once.
    const resolver = localKeyResolver(staffTokenIssuer);
    authenticator = new JwtVerifier({
      issuer: config.AUTH_ISSUER_URL,
      audience: config.AUTH_AUDIENCE,
      getKey: (header, token) => resolver.then((getKey) => getKey(header, token)),
      logger,
    });
    accessControl = new RoleTableAccessControl();
    logger.info("auth: native staff sign-in (own ES256 issuer, role-table authorization)");
  } else {
    if (config.AUTH_JWKS_URL === undefined || config.AUTH_ISSUER_URL === undefined) {
      throw new Error(
        "Runtime composition requires AUTH_ISSUER_URL + AUTH_JWKS_URL — there is no fake identity provider (D-048).",
      );
    }
    authenticator = new JwtVerifier({
      issuer: config.AUTH_ISSUER_URL,
      audience: config.AUTH_AUDIENCE,
      jwksUrl: config.AUTH_JWKS_URL,
      logger,
    });

    if (config.KETO_READ_URL !== undefined) {
      accessControl = new CachedAccessControl(
        new KetoAccessControl({
          readUrl: config.KETO_READ_URL,
          fetch: createOryFetch(config.ORY_API_KEY),
          // Same signal createOryFetch uses (isOryNetworkApiKey, not a bare !== undefined — a
          // blank-but-set key must resolve the same way in both places, see that function's doc):
          // an API key means Ory Network, whose OPL-compiled namespaces require subject-set tuples
          // (see keto.ts's subjectConvention doc). Absent ⇒ self-hosted Keto
          // (infrastructure/docker/keto/keto.yml), unchanged subject_id behavior.
          subjectConvention: isOryNetworkApiKey(config.ORY_API_KEY) ? "subject_set" : "subject_id",
          logger,
        }),
        redis.cache,
      );
    } else if (config.APP_ENV === "local") {
      // Local-only escape hatch; anything else without Keto fails CLOSED at startup.
      accessControl = { authorize: () => Promise.resolve(true) };
      logger.warn("authorization is permissive: KETO_READ_URL unset and APP_ENV=local");
    } else {
      throw new Error(
        "KETO_READ_URL is required outside APP_ENV=local (authorization fails closed).",
      );
    }
  }

  const health = new HealthRegistry();
  health.register({
    name: "postgres",
    probe: async () => {
      await prisma.$queryRawUnsafe("SELECT 1");
    },
  });
  health.register(redis.healthCheck());

  // M2-2: real adapter only once endpoint + credentials are configured — mirrors every other
  // `deps.X ?? default`-style optional provider in this composition root; local/tests build the
  // graph unchanged (side-effect-free, no Docker required) via the InMemoryObjectStorage fallback.
  const objectStorage: ObjectStoragePort =
    config.S3_ENDPOINT !== undefined &&
    config.S3_ACCESS_KEY_ID !== undefined &&
    config.S3_SECRET_ACCESS_KEY !== undefined
      ? new StorageServiceObjectStorage(
          new S3StorageService(
            createS3Client({
              endpoint: config.S3_ENDPOINT,
              region: config.S3_REGION,
              forcePathStyle: config.S3_FORCE_PATH_STYLE,
              accessKeyId: config.S3_ACCESS_KEY_ID,
              secretAccessKey: config.S3_SECRET_ACCESS_KEY,
            }),
            config.S3_BUCKET_MEDIA,
          ),
        )
      : new InMemoryObjectStorage();

  // C2-4: unlike objectStorage/paymentProvider, a real TotpMfaProvider needs no external
  // account/credentials — only a CryptoPort — so it is built unconditionally rather than gated on
  // config presence. `assertProductionMfaConfigured` (api.ts) checks the resolved provider's
  // identity, not this composition's branching, so `local` and non-local share this exact path.
  const mfaProviders: MfaProviderResolver = new MapMfaProviderResolver([
    // G-87: secrets are encrypted under MFA_TOTP_KEY when set; absent ⇒ the legacy constant (local only).
    new TotpMfaProvider(
      new NodeCrypto(),
      clock,
      config.MFA_TOTP_KEY === undefined ? {} : { keyRef: config.MFA_TOTP_KEY },
    ),
  ]);

  // C2-2: same present/absent convention as `objectStorage` above — `undefined` here is the exact
  // signal `assertProductionPaymentProviderConfigured` (`api.ts`) fails closed on outside `local`.
  const paymentProvider: PaymentProvider | undefined =
    config.STRIPE_SECRET_KEY !== undefined && config.STRIPE_WEBHOOK_SECRET !== undefined
      ? new StripePaymentProvider({
          secretKey: config.STRIPE_SECRET_KEY,
          webhookSecret: config.STRIPE_WEBHOOK_SECRET,
          apiBase: config.STRIPE_API_BASE,
          fetch: async (url, init) => fetch(url, init),
          logger,
        })
      : undefined;

  // WP-13: merchant PSP credentials. The vault and the Paymob factory come together or not at all,
  // so a merchant can never be handed a Paymob provider whose secrets were sealed by a stub.
  const envelopePaymentVault: EnvelopePaymentCredentialVault | undefined =
    config.PAYMENT_CREDENTIALS_KEK_REF !== undefined
      ? buildPaymentCredentialVault(
          config.PAYMENT_CREDENTIALS_KEK_REF,
          config.PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS,
        )
      : undefined;
  const paymentCredentialVault: PaymentCredentialVault | undefined = envelopePaymentVault;
  const providerRegistrations: readonly ProviderRegistration[] =
    paymentCredentialVault !== undefined ? [paymobRegistration(logger)] : [];

  // Project 5: carriers come together with their vault and public webhook origin, or not at all.
  const envelopeCarrierVault: EnvelopeCarrierCredentialVault | undefined =
    config.SHIPPING_CREDENTIALS_KEK_REF !== undefined
      ? buildCarrierCredentialVault(
          config.SHIPPING_CREDENTIALS_KEK_REF,
          config.SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS,
        )
      : undefined;
  const carrierCredentialVault: CarrierCredentialVault | undefined = envelopeCarrierVault;
  const carrierRegistrations: readonly CarrierRegistration[] =
    config.SHIPPING_CREDENTIALS_KEK_REF !== undefined && config.ADMIN_API_PUBLIC_URL !== undefined
      ? [
          bostaRegistration({
            webhookUrl: bostaWebhookUrl(config.ADMIN_API_PUBLIC_URL),
            cities: new BostaCityDirectory(),
          }),
        ]
      : [];
  const adPlatformCredentialVault: CredentialVaultPort | undefined =
    config.AD_PLATFORM_CREDENTIALS_KEK_REF !== undefined
      ? buildAdPlatformCredentialVault(config.AD_PLATFORM_CREDENTIALS_KEK_REF)
      : undefined;

  const adPlatformDelivery =
    adPlatformCredentialVault === undefined
      ? undefined
      : buildAdPlatformDelivery({
          prisma,
          vault: adPlatformCredentialVault,
          clock,
          idGenerator,
          ruleSetKey: config.TRACKING_RULE_SET_KEY,
        });

  const platformBillingPayments = buildPlatformBillingPayments(config);
  const platformBillingStoredMethod = buildPlatformBillingStoredMethod(
    config,
    paymentCredentialVault,
    logger,
  );

  // ADR-0014 8f shape: the platform-operator tenant scope. Under `multi` it is the deployment
  // tenant (`TENANT_DEFAULT_ID`) and `LicensingController`'s platformOnly guard is live; under
  // `single` there is only one tenant, so it IS the platform and the guard is inert — the same
  // `deploymentScope` logic `apps/admin/src/http/server.ts` uses for the HTTP surface.
  const platformTenantId = config.TENANT_DEFAULT_ID;
  const licensing = wireLicensing({
    prisma,
    serializer,
    idGenerator,
    clock,
    payments: platformBillingPayments,
    storedMethodBilling: platformBillingStoredMethod,
    platformTenantId: config.TENANT_MODE === "multi" ? platformTenantId : undefined,
  });

  return {
    config,
    logger,
    clock,
    idGenerator,
    prisma,
    redis,
    kafka,
    serializer,
    authenticator,
    accessControl,
    ...(staffTokenIssuer === undefined ? {} : { staffTokenIssuer }),
    rateLimiter: new RedisRateLimiter(redis.client),
    leadEmissionLedger: new RedisClaimLedger(redis.client),
    idempotencyKeys: new RedisIdempotencyKeyStore(redis.client),
    distributedLock: new RedisDistributedLock(redis.client),
    health,
    metrics: new RuntimeMetrics(),
    objectStorage,
    paymentProvider,
    providerRegistrations,
    paymentCredentialVault,
    carrierRegistrations,
    carrierCredentialVault,
    credentialReseal: buildCredentialResealPlan({
      prisma,
      paymentVault:
        config.PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS === undefined
          ? undefined
          : envelopePaymentVault,
      carrierVault:
        config.SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS === undefined
          ? undefined
          : envelopeCarrierVault,
    }),
    ...(adPlatformCredentialVault === undefined ? {} : { adPlatformCredentialVault }),
    ...(adPlatformDelivery === undefined
      ? {}
      : {
          adPlatformConnections: adPlatformDelivery.connections,
          adPlatformDeliverySync: adPlatformDelivery.sync,
        }),
    platformBillingPayments,
    platformBillingStoredMethod,
    licensing,
    platformTenantId,
    mfaProviders,
    mfaConfigured: isMfaConfigured(mfaProviders, config),
    staffTwoStepRequired: config.STAFF_TWO_STEP === "required",
  };
}

/**
 * Morbeh's own billing PSP as Licensing's `PaymentsPort` (WP-14 T14.4). Reads ONLY the dedicated
 * `PLATFORM_BILLING_STRIPE_*` pair — never `STRIPE_*` (the store's account) and never anything a
 * merchant configured — and takes no tenant, so it cannot resolve a provider from one. The adapter is
 * handed a bare `PaymentProvider`, not a resolver: see `PlatformBillingPaymentsAdapter`.
 *
 * Half-configured (one of the two set) ⇒ `undefined` and the boot guard names what is missing.
 * The billing webhook secret equal to the store's ⇒ throws: the same Stripe endpoint would deliver
 * billing events to the store's webhook handler.
 */
export function buildPlatformBillingPayments(
  config: Pick<
    RuntimeConfig,
    | "PLATFORM_BILLING_STRIPE_SECRET_KEY"
    | "PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET"
    | "STRIPE_WEBHOOK_SECRET"
    | "STRIPE_API_BASE"
  >,
): PaymentsPort | undefined {
  const secretKey = config.PLATFORM_BILLING_STRIPE_SECRET_KEY;
  const webhookSecret = config.PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET;
  if (secretKey === undefined || webhookSecret === undefined) return undefined;
  if (webhookSecret === config.STRIPE_WEBHOOK_SECRET) {
    throw new Error(
      "PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET must not equal STRIPE_WEBHOOK_SECRET: billing needs its own " +
        "Stripe webhook endpoint, or its events would be delivered to the merchant-store webhook handler (WP-14).",
    );
  }
  return new PlatformBillingPaymentsAdapter({
    provider: new StripePaymentProvider({
      secretKey,
      webhookSecret,
      apiBase: config.STRIPE_API_BASE,
      fetch: async (url, init) => fetch(url, init),
      logger,
    }),
  });
}

/**
 * The real credential vault (WP-13): `@platform/secrets`' envelope encryption over
 * `@platform/security`'s `NodeCrypto` (AES-256-GCM; the data key is wrapped under a KEK derived from
 * `kekRef`). A KMS-backed `CryptoPort` satisfies the same `KeyWrapCipher` shape and can replace
 * `NodeCrypto` here without touching Payments.
 */
function buildPaymentCredentialVault(
  kekRef: string,
  previousKekRef?: string,
): EnvelopePaymentCredentialVault {
  const aliases = new KeyAliasRegistry();
  // O15: the trusted keys for the alias. Registered oldest first, so the CURRENT ref is the one new
  // seals use and the first one an open tries; the previous ref only exists while rotating.
  if (previousKekRef !== undefined) aliases.set("payments-credentials", previousKekRef);
  aliases.set("payments-credentials", kekRef);
  return new EnvelopePaymentCredentialVault(
    new EnvelopeCipher(new NodeCrypto(), aliases),
    "payments-credentials",
  );
}

/**
 * The real carrier credential vault (Project 5): the same envelope encryption as the payments vault,
 * but under its OWN alias and KEK (`SHIPPING_CREDENTIALS_KEK_REF`), so rotating one never touches
 * the other.
 */
function buildCarrierCredentialVault(
  kekRef: string,
  previousKekRef?: string,
): EnvelopeCarrierCredentialVault {
  const aliases = new KeyAliasRegistry();
  if (previousKekRef !== undefined) aliases.set("shipping-credentials", previousKekRef);
  aliases.set("shipping-credentials", kekRef);
  return new EnvelopeCarrierCredentialVault(
    new EnvelopeCipher(new NodeCrypto(), aliases),
    "shipping-credentials",
  );
}

/**
 * The real ad platform credential vault (Lead Site Part D1), built exactly like
 * `buildCarrierCredentialVault`: `@platform/secrets`' envelope encryption over `@platform/security`'s
 * `NodeCrypto`, the data key wrapped under a KEK derived from `kekRef`, under its OWN alias. The stored
 * row does NOT carry the key reference (O15, envelope v2): with `NodeCrypto` it IS the key material, so
 * the cipher opens only with the keys of this trusted alias registry.
 */
export function buildAdPlatformCredentialVault(kekRef: string): CredentialVaultPort {
  const alias = "ad-platform-credentials";
  const aliases = new KeyAliasRegistry();
  aliases.set(alias, kekRef);
  return new EnvelopeCredentialVault(new EnvelopeCipher(new NodeCrypto(), aliases), alias);
}

/**
 * O15: the targets of the boot-time re-seal, one per sealed-credential table, each only while the
 * matching `*_PREVIOUS` key is set. The billing card tokens are sealed with the payments vault, so
 * they ride along with payments. `undefined` when no rotation is under way.
 */
export function buildCredentialResealPlan(deps: {
  readonly prisma: RuntimeCore["prisma"];
  readonly paymentVault: EnvelopePaymentCredentialVault | undefined;
  readonly carrierVault: EnvelopeCarrierCredentialVault | undefined;
}): CredentialResealPlan | undefined {
  const { paymentVault, carrierVault } = deps;
  const targets: CredentialResealPlan["targets"][number][] = [];
  if (paymentVault !== undefined) {
    const rewrap = (sealed: string): Promise<string> => paymentVault.reseal(sealed);
    targets.push(
      { name: "payments", store: new PrismaPaymentSealedCredentialStore(deps.prisma), rewrap },
      { name: "billing", store: new PrismaBillingSealedCredentialStore(deps.prisma), rewrap },
    );
  }
  if (carrierVault !== undefined) {
    targets.push({
      name: "shipping",
      store: new PrismaShippingSealedCredentialStore(deps.prisma),
      rewrap: (sealed) => carrierVault.reseal(sealed),
    });
  }
  return targets.length === 0 ? undefined : { targets };
}

/**
 * Lead Site Part D1 (Task 4): the delivery side of the ad platform connections. The runtime builds its OWN
 * ad-platforms instance over the same tables and the same real vault (stateless; no `deliverySync`, so there
 * is no cycle with the admin's instance that triggers the sync) and derives from it the connection reader the
 * tracking runtime resolves `conn://` credentials through and the `AdPlatformDeliverySync` the admin calls
 * after a connection is saved.
 */
export function buildAdPlatformDelivery(input: {
  readonly prisma: Database;
  readonly vault: CredentialVaultPort;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
  readonly ruleSetKey: string;
}): { readonly connections: ConnectionsForDelivery; readonly sync: DeliverySyncPort } {
  const connections = connectionsForDelivery(
    wireAdPlatforms({
      prisma: input.prisma,
      vault: input.vault,
      clock: input.clock,
      idGenerator: input.idGenerator,
    }).internal,
  );
  return {
    connections,
    sync: new AdPlatformDeliverySync({
      store: new PrismaTrackingRegistryStore(input.prisma, input.idGenerator),
      connections,
      siteTypeOf: prismaSiteTypeOf(input.prisma),
      clock: input.clock,
      ruleSetKey: input.ruleSetKey,
    }),
  };
}

/**
 * The shop's site type from its own settings row (tenancy owns the table; the default for a shop that never
 * saved settings is `store`, as `StoreSettings.defaults()`). A value that is not a site type is corrupt data:
 * it throws rather than guessing which events the shop may receive.
 */
export function prismaSiteTypeOf(prisma: Database): (tenantId: string) => Promise<SiteType> {
  return async (tenantId) => {
    const row = await runReadScoped(prisma, tenantId, (client) =>
      client.storeSettings.findFirst({ where: { tenantId }, select: { siteType: true } }),
    );
    if (row === null) return "store";
    if (row.siteType === "store" || row.siteType === "lead_site") return row.siteType;
    throw new Error("store settings site type is not a site type");
  };
}

/**
 * Real `PaymentVerificationPort` (Sprint A1 Task 5, G-39-adjacent): checks the `payment_intents`
 * table directly — the same schema/read-model `PrismaPaymentIntentRepository` writes to (reused,
 * not duplicated) — for a `captured` intent matching both the caller-supplied id and order.
 * Read-only, tenant-scoped; never imports `@platform/payments` (Orders/Payments stay decoupled at
 * the code level, same convention as every other cross-context port in this codebase).
 */
export class PrismaPaymentVerificationAdapter implements PaymentVerificationPort {
  private readonly prisma: RuntimeCore["prisma"];

  /** ADR-0014 (WP-10, T10.3): stateless per tenant — `PaymentVerificationPort.hasCapturedPayment` carries `tenantId` per call. */
  constructor(prisma: RuntimeCore["prisma"]) {
    this.prisma = prisma;
  }

  async hasCapturedPayment(
    orderId: string,
    paymentRef: string,
    tenantId: string,
  ): Promise<boolean> {
    const row = await runReadScoped(this.prisma, tenantId, (client) =>
      client.paymentIntent.findFirst({
        where: { id: paymentRef, orderRef: orderId, tenantId, status: "captured" },
        select: { id: true },
      }),
    );
    return row !== null;
  }
}

/**
 * Real `RefundVerificationPort` (Phase A.2, F-04 closure): sums `charges`/`refunds` across every
 * payment intent for the order (same `payment_intents`/`charges`/`refunds` schema
 * `PrismaPaymentIntentRepository` already writes, reused not duplicated) to derive the refundable
 * ceiling — captured minus already-refunded, in the requested currency — and compares the
 * caller-supplied amount against it. Read-only, tenant-scoped; takes only the pure rule of which
 * refunds hold money (`refundHoldsCapacity`) from `@platform/payments`
 * (same decoupling convention as `PrismaPaymentVerificationAdapter` above). This mirrors that
 * adapter's exact shape: Returns asks Payments' own authoritative ledger, Returns computes nothing
 * itself.
 */
export class PrismaRefundVerificationAdapter implements RefundVerificationPort {
  private readonly prisma: RuntimeCore["prisma"];
  private readonly clock: RuntimeCore["clock"];

  /** ADR-0014 (WP-10, T10.3): stateless per tenant — `RefundVerificationPort.isRefundable` carries `tenantId` per call. */
  constructor(prisma: RuntimeCore["prisma"], clock: RuntimeCore["clock"] = new SystemClock()) {
    this.prisma = prisma;
    this.clock = clock;
  }

  async isRefundable(
    orderRef: string,
    amountMinor: number,
    currency: string,
    tenantId: string,
  ): Promise<boolean> {
    const intents = await runReadScoped(this.prisma, tenantId, (client) =>
      client.paymentIntent.findMany({
        where: { orderRef, tenantId, currency },
        include: { charges: true, refunds: true },
      }),
    );
    const totalCaptured = intents.reduce(
      (sum, intent) =>
        sum + intent.charges.reduce((chargeSum, charge) => chargeSum + charge.amountMinor, 0),
      0,
    );
    // Payments' own rule (N5) says which refunds still hold money: a `failed` one does not, and
    // neither does a reservation nobody sent within 60 s.
    const now = this.clock.now();
    const totalRefunded = intents.reduce(
      (sum, intent) =>
        sum +
        intent.refunds
          .filter((refund) => refundHoldsCapacity(refund, now))
          .reduce((refundSum, refund) => refundSum + refund.amountMinor, 0),
      0,
    );
    return amountMinor <= totalCaptured - totalRefunded;
  }
}

/**
 * Real Returns `PaymentsPort` (Phase A.3, refund execution closure): `services/returns/src/
 * composition.ts` hardcoded an offline no-op (`InMemoryPaymentsAdapter`) as this port in every
 * environment, so an approved, amount-bounded Returns refund had zero downstream Payments effect
 * anywhere in this codebase (flagged, not fixed, by `PHASE_A2_REFUND_SECURITY_CLOSURE_AUDIT.md`
 * Risk 1). This adapter closes it by bridging to Payments' OWN already-real execution path —
 * `RefundPaymentLifecycle` (the identical use case `POST /payment-intents/:id/refund` already
 * uses), reached here through the already-public `wirePayments()`/`PaymentController` — so the
 * money movement goes through the exact same domain invariant (`totalRefunded <= totalCaptured`),
 * optimistic locking, and PSP call as the pre-existing real refund route. No new business logic is
 * introduced; this is wiring, not a new architecture.
 *
 * The target `PaymentIntent` is resolved the same way `PrismaRefundVerificationAdapter` above
 * derives its refundable ceiling: reading Payments' own `payment_intents`/`charges`/`refunds`
 * tables directly, tenant-scoped, never importing `@platform/payments`'s domain/Prisma internals
 * for this read. The WRITE, by contrast, deliberately does go through `@platform/payments`'s public
 * `wirePayments()` — Phase L's own guidance prefers reusing an existing Payments application use
 * case over re-deriving its invariants outside the aggregate.
 *
 * Known, documented limitation (not solved here — no speculative engineering, ADR-0014-class
 * tension left for a future sprint if it ever becomes real): picks the single payment intent for
 * the order+currency with sufficient remaining; does not split a refund across multiple intents.
 * Every order this codebase's checkout flow produces has exactly one `PaymentIntent` per currency.
 *
 * Idempotency (Phase A.4 + A.5): `RefundPaymentLifecycle`'s PSP idempotency key is derived from its
 * own durably-reserved refund id (`payment-lifecycle.use-cases.ts`'s `reserve()`), not a fresh id
 * per call. Through Phase A.4 that only protected retries of ONE reservation's settlement step
 * (e.g. an optimistic-lock conflict); Returns' own caller-supplied idempotency key (this
 * adapter's `idempotencyKey` parameter) was received and then discarded (`_idempotencyKey`,
 * unused) — so a caller retrying the WHOLE `requestRefund()` call (e.g. after a timeout) got a
 * brand-new reservation with a brand-new id, and the PSP could not recognize it as a retry of the
 * same logical refund. Phase A.5 closes this: the key is now threaded straight through to
 * `RefundPaymentLifecycleInput.idempotencyKey`, which `PaymentIntent.requestRefund` uses to find
 * (not recreate) the existing reservation on a full-request retry — see the Phase A.5 report's
 * Idempotency Key Trace / Minimal Fix sections.
 *
 * Atomicity note (Phase A.13.1): Returns' `DecideResolution` now calls this AFTER its own Prisma
 * transaction has already committed — the resolution decision is durable before this ever runs.
 * This method itself is not wrapped in any transaction; internally it opens its OWN independent
 * `prisma.$transaction()`(s) — Phase A.4 split `RefundPaymentLifecycle` into two committed
 * transactions (reserve, then settle) around the PSP call, still on the same shared `prisma`
 * client. None of these are atomically joined with Returns' own transaction, and none needs to be:
 * no Postgres transaction (Returns' or Payments') is open while the PSP call is in flight. See
 * PHASE_A13_1_RETURNS_REFUND_TRANSACTION_BOUNDARY_CLOSURE_REPORT.md and the Phase A.4 report's PSP
 * Ordering / Retry Analysis sections.
 */
export class PrismaPaymentsPortAdapter implements ReturnsPaymentsPort {
  private readonly prisma: RuntimeCore["prisma"];
  private readonly payments: PaymentController;
  private readonly clock: RuntimeCore["clock"];

  /** ADR-0014 (WP-10, T10.3): stateless per tenant — `PaymentsPort.requestRefund` carries `tenantId` per call. */
  constructor(
    prisma: RuntimeCore["prisma"],
    payments: PaymentController,
    clock: RuntimeCore["clock"] = new SystemClock(),
  ) {
    this.prisma = prisma;
    this.payments = payments;
    this.clock = clock;
  }

  /** Every payment of the order in one read, whatever its currency. Never writes, never asks the provider. */
  async readRefunds(
    orderRef: string,
    returnIds: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, ReturnRefundAttempts>> {
    const intents = await runReadScoped(this.prisma, tenantId, (client) =>
      client.paymentIntent.findMany({
        where: { orderRef, tenantId },
        include: { refunds: true },
      }),
    );
    return returnRefundAttempts(
      intents.flatMap((intent) =>
        intent.refunds.map((refund) => ({
          id: refund.id,
          intentId: intent.id,
          idempotencyKey: refund.idempotencyKey,
          status: refund.status,
          occurredAt: refund.occurredAt,
          sentAt: refund.sentAt,
          failureReason: refund.failureReason,
        })),
      ),
      returnIds,
      this.clock.now(),
    );
  }

  /**
   * A refund already recorded under the key is continued on the payment that holds it, BEFORE any balance is looked at:
   * its own amount is part of what is no longer left (M9). Only a new refund picks a payment by what is left on it.
   */
  async requestRefund(
    orderRef: string,
    amountMinor: number,
    currency: string,
    idempotencyKey: string,
    tenantId: string,
  ): Promise<RefundRequestResult> {
    const intents = await runReadScoped(this.prisma, tenantId, (client) =>
      client.paymentIntent.findMany({
        where: { orderRef, tenantId, currency },
        include: { charges: true, refunds: true },
      }),
    );
    const now = this.clock.now();
    const recorded = intents.find((intent) =>
      intent.refunds.some((refund) => refund.idempotencyKey === idempotencyKey),
    );
    // N15: the amount is the return's decision. A refund of another amount under its key is not this refund.
    if (
      recorded?.refunds.some(
        (refund) => refund.idempotencyKey === idempotencyKey && refund.amountMinor !== amountMinor,
      ) === true
    ) {
      return { state: "not_possible" };
    }
    const funded = intents.find((intent) => {
      const captured = intent.charges.reduce((sum, charge) => sum + charge.amountMinor, 0);
      // Payments' own rule (N5), not a copy of it: the domain check downstream agrees, and releases a
      // stale never-sent row before it reserves against its amount.
      const refunded = intent.refunds
        .filter((refund) => refundHoldsCapacity(refund, now))
        .reduce((sum, refund) => sum + refund.amountMinor, 0);
      return captured - refunded >= amountMinor;
    });
    const target = recorded ?? funded;
    if (target === undefined) {
      const unconfirmed = intents.some((intent) =>
        intent.refunds.some((refund) => refund.status === "pending" && refund.sentAt !== null),
      );
      return { state: unconfirmed ? "blocked" : "not_possible" };
    }

    const response = await this.payments.refundLifecycle({
      tenantId,
      paymentIntentId: target.id,
      amountMinor,
      currency,
      idempotencyKey,
    });
    // Each answer by its own name (N9): only a 200 is a paid refund, and an unknown answer is an error.
    const { refundId, code } = (response.body ?? {}) as { refundId?: unknown; code?: unknown };
    if (response.status === 200) return { state: "completed" };
    if (response.status === 202 && typeof refundId === "string") {
      return { state: "unconfirmed", refundId };
    }
    if (response.status === 409 && code === "REFUND_REFUSED") return { state: "refused" };
    if (response.status === 409 && code === "REFUND_UNCONFIRMED") return { state: "blocked" };
    throw new Error(
      `PrismaPaymentsPortAdapter: refund execution failed (status ${response.status}): ` +
        JSON.stringify(response.body),
    );
  }
}

/**
 * Builds the `PaymentController` `PrismaPaymentsPortAdapter` bridges to — a second `wirePayments()`
 * instance from the one `wireAdmin`'s own `payments` screen uses, same convention as
 * `buildPaymentCapturedRuntime` building its own separate Orders slice: stateless composition over
 * the SAME shared `prisma` client and `paymentProvider`, so a second instance is cheap and correct,
 * not duplicated persistence.
 */
export function buildReturnsPaymentsPortAdapter(core: RuntimeCore): PrismaPaymentsPortAdapter {
  const { payments } = wirePayments({
    serializer: core.serializer,
    idGenerator: core.idGenerator,
    clock: core.clock,
    prisma: core.prisma,
    paymentProvider: core.paymentProvider,
    // WP-13: a Returns refund of a Paymob payment goes out through the same per-merchant provider.
    providerRegistrations: core.providerRegistrations,
    paymentCredentialVault: core.paymentCredentialVault,
  });
  return new PrismaPaymentsPortAdapter(core.prisma, payments, core.clock);
}

/**
 * Production Orders slice for the worker: Prisma repository + tx-scoped outbox (ADR-0003) +
 * `MarkOrderPaid` use case + the payments-captured consumer — activities/consumers call the
 * APPLICATION layer only. Tenant scope per ADR-0008: single-tenant deployments pin the
 * configured tenant; multi-tenant consumer sharding is the Tenancy-context follow-up (G-23).
 */
export function buildPaymentCapturedRuntime(
  core: RuntimeCore,
): KafkaConsumerRuntime<PaymentCapturedPayload> {
  const consumerGroup = "orders.payment-captured";
  const outbox = new OutboxWriter({
    store: new PrismaOutboxStore(core.prisma),
    translator: new OrderEventTranslator(),
    serializer: core.serializer,
    clock: core.clock,
    producer: "orders",
  });
  const orders = new PrismaOrderRepository({
    prisma: core.prisma,
    outbox,
    context: rootEventContext(core.idGenerator),
  });
  const markOrderPaid = new MarkOrderPaid({
    orders,
    unitOfWork: new PrismaUnitOfWork(core.prisma),
    idGenerator: core.idGenerator,
    clock: core.clock,
    // M2-7: this consumer path omitted the same verification gate the admin path (`api.ts`) already
    // wires — reuses the identical `PrismaPaymentVerificationAdapter`, no new class, no contract
    // change (the field is already optional on `MarkOrderPaidDeps`).
    paymentVerification: new PrismaPaymentVerificationAdapter(core.prisma),
  });
  const producer = new KafkaMessageProducer(core.kafka);
  return new KafkaConsumerRuntime({
    kafka: core.kafka,
    handler: new PaymentCapturedConsumer({
      markOrderPaid,
      logger: core.logger,
    }),
    consumerGroup,
    serializer: core.serializer,
    processedEvents: new PrismaProcessedEventStore(core.prisma, consumerGroup),
    deadLetters: new DeadLetterPublisher({
      publisher: producer,
      store: new PrismaDeadLetterStore(core.prisma, consumerGroup, core.idGenerator),
      clock: core.clock,
    }),
    retryPublisher: producer,
    clock: core.clock,
    logger: core.logger,
    // F5: without this the runtime silently defaults to `noopMetrics`, so every
    // `messaging_messages_*_total` series the SLO/alert rules query stays absent.
    metrics: core.metrics,
  });
}

/**
 * What the tracking consumer and the delivery-retry sweeper (P1-D2) share, built once per core: the
 * lazily-built per-tenant runtimes (registry, hot-reload watcher, circuit-breaker and token-bucket state,
 * credential resolution) and the durable retry queue. One set of runtimes, not two, so a retry is sent by
 * the SAME adapters and judged by the SAME breaker state as a first send.
 */
interface TrackingTenantParts {
  readonly consumerGroup: string;
  readonly deadLetters: PrismaDeadLetterStore;
  readonly retryQueue: PrismaDeliveryRetryQueue;
  readonly profiles: PrismaTrackingProfileStore;
  readonly settings: TrackingSettingsService;
  readonly tenantRuntimes: TenantRuntimes<TrackingRuntime>;
}

const trackingTenantPartsByCore = new WeakMap<RuntimeCore, TrackingTenantParts>();

function trackingTenantParts(core: RuntimeCore): TrackingTenantParts {
  const existing = trackingTenantPartsByCore.get(core);
  if (existing !== undefined) return existing;

  const registryStore = new PrismaTrackingRegistryStore(core.prisma, core.idGenerator);

  const consumerGroup = "tracking.ingest";
  const deadLetters = new PrismaDeadLetterStore(core.prisma, consumerGroup, core.idGenerator);
  const retryQueue = new PrismaDeliveryRetryQueue(core.prisma, core.idGenerator);
  const profiles = new PrismaTrackingProfileStore(core.prisma, core.idGenerator);
  const secrets = createSecretProvider();
  // P2-D1: the per-store consent policy every event is stamped with (30 s cache, unreadable => notice_only).
  const settings = new TrackingSettingsService({
    store: new PrismaTrackingStoreSettingsStore(core.prisma),
    clock: core.clock,
    onError: (cause) =>
      core.logger.warn(
        "tracking: store settings unreadable, consent policy falls back to notice_only",
        {
          error: cause instanceof Error ? cause.name : "unknown",
        },
      ),
  });

  // G-64: one registry, one hot-reload watcher and one ingest engine PER TENANT, built lazily on the
  // first event that names the tenant (the envelope's tenant — never a deployment default). The old
  // shape loaded a single tenant's registry at boot and routed every tenant's events through it.
  //
  // P2-D2: a tenant with no registry definitions (no ad platform connected) loads an EMPTY snapshot — its
  // events update the visitor profile and nothing else — and its watcher keeps polling, so the first
  // connection save is picked up within one poll interval.
  // P2-D7: a store's national phone numbers are made E.164 with the calling code of its currency's market (read once
  // per tenant runtime; a failed read means Egypt's code, never a dropped phone).
  const callingCodeOf = prismaStoreCallingCodeOf(core.prisma, (cause) =>
    core.logger.warn("tracking: store currency unreadable, phone country code falls back to 20", {
      error: cause instanceof Error ? cause.name : "unknown",
    }),
  );
  const tenantRuntimes = new TenantRuntimes<TrackingRuntime>(async (tenantId) => {
    const defaultCountryCode = await callingCodeOf(tenantId);
    const snapshot = await loadTrackingRegistry(registryStore, tenantId);
    const handle = new TrackingRegistryHandle(snapshot, await registryStore.signal(tenantId));
    const watcher = new TrackingRegistryWatcher({
      handle,
      store: registryStore,
      tenantId,
      logger: core.logger,
      intervalMs: core.config.TRACKING_REGISTRY_POLL_MS,
    });
    watcher.start();
    const runtime = wireTrackingRuntime({
      db: core.prisma,
      idGenerator: core.idGenerator,
      secrets,
      registry: handle,
      ruleSetKey: core.config.TRACKING_RULE_SET_KEY,
      clock: core.clock,
      processed: new PrismaProcessedEventStore(core.prisma, consumerGroup),
      deadLetters,
      logger: core.logger,
      retryQueue,
      profiles,
      consentPolicy: settings,
      defaultCountryCode,
      ...(core.adPlatformConnections === undefined
        ? {}
        : { connectionCredentials: core.adPlatformConnections }),
    });
    return { runtime, stop: () => watcher.stop() };
  });

  const parts: TrackingTenantParts = {
    consumerGroup,
    deadLetters,
    retryQueue,
    profiles,
    settings,
    tenantRuntimes,
  };
  trackingTenantPartsByCore.set(core, parts);
  return parts;
}

/** Records redacted per transaction, and how long one retention pass may run. */
const RETENTION_BATCH = 100;
const RETENTION_BUDGET_MS = 4 * 60_000;

/**
 * Tracking P1-D10: one pass of the privacy retention — deletes anonymous visitor profiles past their 400 days and
 * removes the IP and user agent from event records older than 90 days (and, since P2-D8, the network fields and the
 * rows of attribution snapshots). The caller owns the schedule and the single-flight lock (`startTrackingRetention`);
 * this is just the work.
 *
 * NOT gated by `TRACKING_INGEST_ENABLED` (whole-branch review A3): the switch turns capture and delivery off, but
 * profiles, snapshots and event records written while it was on are still personal data with a clock running, so
 * the clock-based cleanup keeps running with it off. It builds only its own database adapters — no tenant runtime,
 * no registry watcher, no consumer is created (`trackingTenantParts` is never touched). A table that does not exist
 * yet (a deployment ahead of its migration) fails inside the pass: `runTrackingRetention` counts it in `errored`
 * and the timer logs the pass, then the next tick tries again.
 */
export function buildTrackingRetention(core: RuntimeCore): () => Promise<TrackingRetentionReport> {
  const profiles = new PrismaTrackingProfileStore(core.prisma, core.idGenerator);
  const events = new PrismaEventNetworkRedaction(core.prisma);
  const snapshots = new PrismaAttributionSnapshotStore(core.prisma);
  return () =>
    runTrackingRetention({
      profiles,
      events,
      // P2-D8: IP/UA of an order's attribution snapshot after 90 days, the row after 400.
      snapshots,
      clock: core.clock,
      batchSize: RETENTION_BATCH,
      budgetMs: RETENTION_BUDGET_MS,
    });
}

/**
 * Tracking P1-D2: one pass of the durable per-destination retry — claims due rows from
 * `tracking.delivery_retries` and re-delivers each with its original event id through the tenant's own
 * tracking runtime. Returns `null` when tracking ingest is off (nothing is ever parked then), so an
 * unseeded deployment never reads the table. The caller owns the schedule and the single-flight lock
 * (`startDeliveryRetrySweep`); this is just the work.
 */
export function buildDeliveryRetrySweep(
  core: RuntimeCore,
): ((heartbeat?: () => Promise<boolean>) => Promise<RetrySweepReport>) | null {
  if (!core.config.TRACKING_INGEST_ENABLED) return null;
  const { retryQueue, tenantRuntimes } = trackingTenantParts(core);
  // The batch, budget, lease and lock sizes live together in `delivery-retry-bounds.ts`, where the bound that
  // relates them (lock < lease, pass = budget + one entry) is stated and tested.
  return (heartbeat) =>
    sweepDeliveryRetries({
      queue: retryQueue,
      runtimeFor: async (tenantId) => (await tenantRuntimes.for(tenantId)).retry(),
      clock: core.clock,
      batchSize: RETRY_SWEEP_BATCH,
      leaseMs: RETRY_SWEEP_LEASE_MS,
      budgetMs: RETRY_SWEEP_BUDGET_MS,
      entryTimeoutMs: RETRY_ENTRY_TIMEOUT_MS,
      ...(heartbeat === undefined ? {} : { heartbeat }),
      random: Math.random,
    });
}

/**
 * Tracking ingest slice (P1.3, investigation C-07): the consumer of
 * `tracking.event.captured.v1` — the one thing that was missing for the tracking platform to
 * function. The collector published to that topic and **nothing subscribed**, so every beacon was
 * accepted, written to Kafka, and aged out unprocessed: no validation, no enrichment, no identity
 * stitching, no attribution, no consent-gated delivery. All of it ran through
 * `ingestTrackingEvent`, which had zero callers.
 *
 * Reuses the SAME infrastructure the payments consumer uses — `KafkaConsumerRuntime`, the Postgres
 * inbox (`PrismaProcessedEventStore`), the DLQ topic + row, retry topics — rather than inventing a
 * second consumer stack.
 *
 * **Scope (P1.3).** Ingest only. Replay, the inspector timeline, and the event/parameter definition
 * registries are not wired: they need `packages/tracking`'s `runtime/{replay-runtime,telemetry}.ts`,
 * `inspector/timeline.ts` and `definitions/{event-definition,parameter}.ts`, which K7 deferred for
 * lack of primary-source evidence (`K7_FINAL_RECONCILIATION_REPORT.md`, and the per-symbol analysis
 * in `TRACKING_COMPATIBILITY_REPORT.md`). Nothing on the ingest path resolves any of them — the
 * records written here are the same immutable base-plus-revision rows replay reads, so enabling
 * replay later needs no data migration.
 *
 * Returns `null` when `TRACKING_INGEST_ENABLED` is off, so an unseeded deployment is unchanged.
 */
export function buildTrackingIngestRuntime(
  core: RuntimeCore,
): KafkaConsumerRuntime<TrackingCapturedPayload> | null {
  if (!core.config.TRACKING_INGEST_ENABLED) return null;

  const { consumerGroup, deadLetters, tenantRuntimes } = trackingTenantParts(core);
  const producer = new KafkaMessageProducer(core.kafka);

  return new KafkaConsumerRuntime({
    kafka: core.kafka,
    handler: new TrackingIngestHandler({
      // A provider, not a fixed object: each call pins the snapshot current at that moment, so a
      // hot reload landing mid-event cannot change the definitions under it. Keyed by the
      // envelope's tenant (G-64).
      ingest: async (tenantId) => (await tenantRuntimes.for(tenantId)).ingest(),
      deadLetters,
      logger: core.logger,
      clock: core.clock,
    }),
    consumerGroup,
    serializer: core.serializer,
    processedEvents: new PrismaProcessedEventStore(core.prisma, consumerGroup),
    deadLetters: new DeadLetterPublisher({
      publisher: producer,
      store: deadLetters,
      clock: core.clock,
    }),
    retryPublisher: producer,
    clock: core.clock,
    logger: core.logger,
    metrics: core.metrics,
  });
}
