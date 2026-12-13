import { isIP } from "node:net";
import { logger } from "@platform/utils";
import { z } from "zod";

/**
 * Typed runtime configuration (Sprint 2.9). The ONLY place `process.env` is read — every
 * entrypoint calls `loadRuntimeConfig()` once and injects values downward. Extends the
 * infrastructure groups already validated by `@platform/config` with the runtime-only groups
 * (Kafka/Temporal/Ory/tenancy). Secrets support `*_FILE` variants upstream (doc 14).
 */
const schema = z
  .object({
    APP_ENV: z.enum(["local", "development", "staging", "production"]).default("local"),
    PORT: z.coerce.number().int().positive().default(3080),
    /**
     * The address the API binds. Default "0.0.0.0" (IPv4 on every interface), which boots on any host.
     * "::" is dual-stack on Linux and is what Railway private networking needs (`runtime-api.railway.internal`
     * resolves to IPv6); set it there. An IPv4 or IPv6 literal only: anything else is dropped with a
     * warning and the default is used (see `sanitizeListenHost`), never a boot failure.
     */
    API_LISTEN_HOST: z.string().default("0.0.0.0"),

    DATABASE_URL: z.string().min(1),
    // Phase A.13 (Task 1/2): mirrors @platform/config/server's serverEnvSchema field names/defaults
    // exactly (packages/config/src/server/env.ts) — this runtime entrypoint validates its OWN config
    // (loadRuntimeConfig is "the ONLY place process.env is read", per this file's own header comment)
    // rather than depending on @platform/config/server, so these three were previously simply absent
    // here: `buildRuntimeCore` (composition.ts) constructed its PrismaClient from an object missing
    // `poolMax`/`connectTimeoutMs` entirely (silenced only by an unsafe `as` cast), so pool sizing and
    // connect-timeout were never configurable for the actual production runtime, only for the unrelated
    // per-service composition roots that DO use `@platform/config/server`.
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
    DATABASE_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(30_000),
    REDIS_URL: z.string().min(1),
    REDIS_KEY_PREFIX: z.string().default("morbeh:"),

    KAFKA_BROKERS: z.string().min(1).default("localhost:19092"),
    KAFKA_CLIENT_ID: z.string().default("morbeh-runtime"),

    /**
     * How integration events get from `platform.outbox` to the worker's consumers.
     *
     * - `kafka` (default, unchanged): the relay publishes rows to the broker and each consumer reads
     *   its topic from there. Needs a reachable broker with every topic provisioned.
     * - `postgres`: no broker. The worker delivers each outbox row straight to the consumers
     *   registered for its topic, in-process, and the row carries its own retry state
     *   (`outbox-delivery-runtime.ts`). Same consumers, same inbox idempotency, same dead-letter rows;
     *   what is given up is stated in that file. For a deployment that cannot run a broker.
     *
     * Read by the worker and by `provision-topics.ts` (which becomes a no-op under `postgres`). The
     * API never publishes to the broker itself, so the value does not change how it behaves.
     */
    EVENT_TRANSPORT: z.enum(["kafka", "postgres"]).default("kafka"),

    // ── Phase A.23: CDC (Debezium/Kafka Connect) watchdog ──
    /**
     * Kafka Connect REST base URL (e.g. `http://localhost:8083` in compose, `http://debezium-connect:8083`
     * in k8s — matches `infrastructure/docker/debezium/register-connector.sh` / `infrastructure/k8s/
     * 70-debezium.yaml`). Absent ⇒ the watchdog job no-ops (same present/absent convention as S3/Stripe
     * above) — local/tests never require Kafka Connect to be reachable.
     */
    KAFKA_CONNECT_URL: z.string().url().optional(),
    /** Comma-separated connector names the watchdog polls. Matches the one production connector today. */
    KAFKA_CONNECT_CDC_CONNECTORS: z.string().default("lumo-outbox"),
    /** Watchdog poll interval (A.22 §4b: a ~45s+ Postgres outage reliably produces a terminal FAILED task). */
    CDC_WATCHDOG_INTERVAL_MS: z.coerce.number().int().positive().default(30_000),
    /** Restart-loop guard (Task 4 Case D): max automatic restarts per connector+task inside the rolling window. */
    CDC_WATCHDOG_MAX_RESTARTS: z.coerce.number().int().positive().default(5),
    /** Rolling window (ms) the restart cap above applies over. */
    CDC_WATCHDOG_RESTART_WINDOW_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(60 * 60 * 1000),

    TEMPORAL_ADDRESS: z.string().default("localhost:7233"),

    AUTH_ISSUER_URL: z.string().url().optional(),
    AUTH_JWKS_URL: z.string().url().optional(),
    AUTH_AUDIENCE: z.string().default("morbeh-admin"),
    /**
     * Plan 1B-2: who signs staff in. `ory` (default) = Hydra/Kratos/Keto as today. `native` = this
     * runtime verifies passwords (Plan 1B-1), signs ES256 tokens with AUTH_SIGNING_KEY, and authorises
     * with the fixed staff role table — no Ory service is needed.
     */
    AUTH_MODE: z.enum(["ory", "native"]).default("ory"),
    /** Plan 1B-2: EC P-256 PKCS#8 private key (PEM, or base64 of the PEM). Secret. Required when native. */
    AUTH_SIGNING_KEY: z.string().min(1).optional(),
    STAFF_TOKEN_TTL_SECONDS: z.coerce.number().int().min(300).max(86_400).default(7200),
    /**
     * Plan 1C: Morbeh's OWN Resend API key (`re_...`), for Morbeh -> merchant/staff mail only. SECRET — set it only in Railway Variables; never log or commit it.
     * Absent ⇒ emails are written to the log (recipient + subject only) instead of being sent.
     */
    RESEND_API_KEY: z.string().min(10).optional(),
    /** Plan 1C: the From header. The default is Resend's sandbox sender, which only delivers to the Resend account's own address. */
    EMAIL_FROM: z.string().min(3).default("Morbeh <onboarding@resend.dev>"),
    /**
     * Wave 2b2 (D45/D48): merchants' own email keys (Settings > Notifications > Email account) are
     * sealed under this key-encryption key, SEPARATE from the payment and shipping ones. SECRET, min
     * 32 chars. The two keys above are Morbeh's OWN account (staff invites, password reset, Morbeh ->
     * merchant mail) and are NEVER used for a store's customer mail. Absent outside `local` => saving a
     * store's email account answers 503 NOT_CONFIGURED "Not available yet" and no customer mail is sent.
     */
    EMAIL_CREDENTIALS_KEK_REF: z.string().min(32).optional(),
    /**
     * Wave 2b2 Task 3 (D52): lets a store connect its own mailbox over SMTP (Gmail app password,
     * Outlook, Zoho or any server) instead of a Resend key. NOT a secret. Off by default because
     * Railway blocks outbound SMTP below the Pro plan: with it off, saving a mailbox answers 503
     * NOT_CONFIGURED, `GET /notifications/email-connection` says `smtpAvailable: false`, and an
     * existing mailbox connection sends nothing. Turn it on only after the plan allows SMTP.
     */
    EMAIL_SMTP_ENABLED: z
      .string()
      .default("false")
      .transform((v) => v.trim().toLowerCase() === "true"),
    /**
     * Wave 3b-1b-2: partial-quantity fulfilment. Read ONCE at boot: changing it needs a redeploy of
     * runtime-api. Off by default and fail-safe: only `true` (any case, surrounding spaces ignored)
     * turns it on, so `1`, `on`, `yes` or a typo stay OFF. While off, the API still enforces
     * capacity (an old whole-order request that no longer fits answers 409 `OVER_FULFILLMENT`) but
     * refuses a SECOND quantity-consuming fulfilment of an order (409
     * `PARTIAL_FULFILLMENT_DISABLED`), so no multi-fulfilment state exists. Activation order: deploy
     * runtime-api (flag off) -> deploy admin-web -> verify both SHAs -> set true on runtime-api and
     * redeploy it. Not a secret.
     */
    PARTIAL_FULFILLMENT_ENABLED: z
      .string()
      .default("false")
      .transform((v) => v.trim().toLowerCase() === "true"),
    /** Plan 1C: public origin of admin-web; the password-reset email links to `${ADMIN_PUBLIC_URL}/reset-password`. */
    ADMIN_PUBLIC_URL: z.string().url().optional(),
    /** Plan 1B-2: first owner, created once at boot. Remove the password after first sign-in. */
    BOOTSTRAP_OWNER_EMAIL: z.string().email().optional(),
    BOOTSTRAP_OWNER_PASSWORD: z.string().min(12).optional(),
    /** G-87: key the TOTP secrets are encrypted under. Secret, ≥32 chars. Absent ⇒ legacy constant (local only). */
    MFA_TOTP_KEY: z.string().min(32).optional(),
    /**
     * Wave 1f (D25/D31): two-step verification is mandatory for every staff and merchant sign-in
     * (`required`, the default) or left to each person (`optional`, the Wave 1e behaviour). Enforced only
     * while the code step is available (AUTH_MODE=native + the real TOTP provider + MFA_TOTP_KEY);
     * outside `local` the API refuses to boot with `required` and no code step (fail closed).
     */
    STAFF_TWO_STEP: z.enum(["required", "optional"]).default("required"),
    KETO_READ_URL: z.string().url().optional(),
    /** Ory Keto write-API base (relation-tuple sync); required outside `local` (H-2, superRefine). */
    KETO_WRITE_URL: z.string().url().optional(),
    /** Ory Kratos public-API base (session whoami); required outside `local` (H-2, superRefine). */
    KRATOS_PUBLIC_URL: z.string().url().optional(),
    /** Ory Kratos admin-API base (identity lookup + session revocation); required outside `local` (H-2). */
    KRATOS_ADMIN_URL: z.string().url().optional(),
    /**
     * The storefront's public origin (G-72) — used to build the signup-completion link
     * (`${STOREFRONT_PUBLIC_URL}/account/signup/complete?token=...`). Absent ⇒
     * `http://localhost:3000`, matching the storefront's own `RUNTIME_API_URL` local-default
     * convention (`apps/storefront/src/lib/runtime-api.ts`).
     */
    STOREFRONT_PUBLIC_URL: z.string().url().optional(),
    /**
     * Ory Network project API key (`ory_pat_...`), attached to Ory's permission/identity APIs by
     * `createOryFetch` (`./ory-fetch.ts`). Absent ⇒ the self-hosted Hydra/Kratos/Keto topology in
     * `infrastructure/docker/docker-compose.yml`, which authenticates none of these calls. Same
     * present/absent convention as S3/Stripe below — not required outside `local`, because
     * self-hosted Ory remains a legitimate production topology (`infrastructure/k8s/` deploys it).
     */
    ORY_API_KEY: z.string().optional(),

    /**
     * G-82: whether this process serves `/openapi.json`, `/docs`, the full `/readyz` body and an
     * anonymous `/metrics`. Unset ⇒ decided by `resolveApiExposure` (open only on a developer machine,
     * closed in the container image). `true` is refused outside `APP_ENV=local`.
     */
    EXPOSE_API_DIAGNOSTICS: z
      .enum(["true", "false"])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === "true")),
    /** G-82: bearer token that lets a scraper read `/metrics` while the diagnostics are closed. */
    METRICS_TOKEN: z.string().min(16).optional(),

    TENANT_MODE: z.enum(["single", "multi"]).default("single"),
    TENANT_DEFAULT_ID: z.string().default("tenant-local"),

    /** Plan 1A: the zone shops get subdomains under (`<slug>.<this>`). Unset ⇒ no automatic subdomain. */
    PLATFORM_STORE_DOMAIN: z.string().min(3).optional(),
    /** Project 1: the plan key new stores start their trial on. Unset (or empty) ⇒ sign-up refused. */
    DEFAULT_PLAN_KEY: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().min(1).optional(),
    ),
    /** Plan 1A: the name merchants CNAME custom domains to. Unset ⇒ custom domains cannot be verified. */
    STOREFRONT_CNAME_TARGET: z.string().min(3).optional(),
    /** Plan 1A: the storefront's public IPv4s, for apex custom domains (comma-separated). */
    STOREFRONT_IPV4: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== ""),
      )
      .pipe(z.array(z.string().ip({ version: "v4" }))),

    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(300),
    OUTBOX_RETENTION_DAYS: z.coerce.number().int().positive().default(7),

    /** C-8: publish platform.outbox rows from the worker on a timer instead of via Debezium CDC. */
    OUTBOX_RELAY_ENABLED: z
      .string()
      .default("false")
      .transform((v) => v.toLowerCase() === "true"),
    /** Poll interval. Lower means fresher events and more database load. */
    OUTBOX_RELAY_INTERVAL_MS: z.coerce.number().int().positive().default(2_000),
    /** Rows published per tick. */
    OUTBOX_RELAY_BATCH_SIZE: z.coerce.number().int().positive().max(1000).default(200),

    // ── Object storage (S3-compatible / MinIO) — M2-2. Same field names as
    // @platform/config/server's serverEnvSchema. Absent ⇒ Media's InMemoryObjectStorage; present ⇒
    // the real StorageServiceObjectStorage. Optional (unlike @platform/config/server, where these
    // are required) because this graph must stay buildable without Docker/MinIO in `local`/tests.
    S3_ENDPOINT: z.string().url().optional(),
    S3_REGION: z.string().default("us-east-1"),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: z
      .string()
      .default("true")
      .transform((v) => v.toLowerCase() === "true"),
    S3_BUCKET_MEDIA: z.string().default("media"),
    /**
     * Plan 2C-3: where the PUBLIC media bucket is served from; an image is shown at
     * `${MEDIA_PUBLIC_BASE_URL}/${storageKey}`. Absent (or empty) ⇒ product-image uploads answer 503.
     */
    MEDIA_PUBLIC_BASE_URL: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.string().url().optional(),
    ),

    // ── Stripe PSP adapter (C2-2) — same present/absent-optionality convention as S3 above. Absent
    // ⇒ Payments' InMemoryPaymentProvider; present (both keys) ⇒ the real StripePaymentProvider.
    /** Stripe secret key (`sk_test_...` / `sk_live_...`). */
    STRIPE_SECRET_KEY: z.string().optional(),
    /** Webhook signing secret (`whsec_...`) for this endpoint, from the Stripe Dashboard/CLI. */
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    /** Override for sandbox/testing; defaults to Stripe's production API. */
    STRIPE_API_BASE: z.string().url().default("https://api.stripe.com"),

    // ── MORBEH'S OWN billing PSP account (WP-14, T14.4) — the account a MERCHANT PAYS INTO for their
    // subscription. Deliberately separate from the STRIPE_* pair above (the account shoppers pay into
    // for a merchant's store) and from every merchant's own credentials: money moves from the merchant
    // to Morbeh, so Morbeh's credentials are the ones on the wire. Both required to enable billing;
    // either absent ⇒ no platform billing adapter (never a stub). The webhook secret must be a
    // DIFFERENT Stripe endpoint from STRIPE_WEBHOOK_SECRET so billing events cannot reach the store's
    // webhook handler (enforced when the runtime composes billing).
    /** Morbeh's billing Stripe secret key (`sk_test_...` / `sk_live_...`). */
    PLATFORM_BILLING_STRIPE_SECRET_KEY: z.string().optional(),
    /** Signing secret (`whsec_...`) of the Stripe endpoint dedicated to Morbeh's billing events. */
    PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET: z.string().optional(),

    // ── MORBEH'S OWN billing account on PAYMOB (G-74 (1)) — charging a merchant's SAVED card with no
    // payer present (tokenization + MIT). Same rule as the Stripe pair above: these are Morbeh's
    // credentials, never a merchant's and never the store's. Secret, HMAC secret, public key and the
    // card integration id are all required to enable it (a partial group refuses to boot); it also
    // needs PAYMENT_CREDENTIALS_KEK_REF, because the card token is sealed with the credential vault.
    /** Morbeh's Paymob secret key (`egy_sk_…`). */
    PLATFORM_BILLING_PAYMOB_SECRET_KEY: z.string().optional(),
    /** Morbeh's Paymob HMAC secret — verifies the card-token callback. */
    PLATFORM_BILLING_PAYMOB_HMAC_SECRET: z.string().optional(),
    /** Morbeh's Paymob public key (`egy_pk_…`) — half of the Unified Checkout URL. */
    PLATFORM_BILLING_PAYMOB_PUBLIC_KEY: z.string().optional(),
    /** The card integration id the interactive first payment (which saves the card) is created against. */
    PLATFORM_BILLING_PAYMOB_INTEGRATION_ID: z.coerce.number().int().positive().optional(),
    /**
     * The MOTO integration id merchant-initiated renewals are charged against. NOT on by default:
     * Paymob must enable a MOTO-type integration on the account. Absent ⇒ no renewal is ever charged
     * (each fails visibly, nothing is sent) — never a fallback to the card integration.
     */
    PLATFORM_BILLING_PAYMOB_MOTO_INTEGRATION_ID: z.coerce.number().int().positive().optional(),
    PLATFORM_BILLING_PAYMOB_REGION: z.enum(["egy", "ksa", "uae"]).default("egy"),

    // ── Merchant payment credentials (WP-13). Merchants' Paymob secrets are sealed with
    // `@platform/secrets`' envelope encryption before they reach Postgres; this is the key-encryption
    // key reference they are sealed under. Absent ⇒ Paymob is UNAVAILABLE (no vault, no adapter is
    // composed, and a merchant cannot enable it) — never a stub. With the local `NodeCrypto` backend
    // the ref IS the key material (an AES key is derived from it), so treat it like STRIPE_SECRET_KEY;
    // with a KMS backend it is that KMS's key reference.
    PAYMENT_CREDENTIALS_KEK_REF: z.string().min(32).optional(),
    // O15 rotation: the KEK ref that was in use BEFORE the current one. Set only while rotating: rows
    // sealed under it keep opening (the current ref is tried first, this one second) and the one-shot
    // re-seal job at boot moves them to the current ref. Refused without the current ref, and refused
    // when equal to it. SECRET (the ref IS the key material with the local backend). Delete it once
    // the boot log line `credential reseal: ... failed 0` has been seen.
    PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS: z.string().min(32).optional(),

    // ── Merchant carrier credentials (Project 5, Bosta). Merchants' carrier API keys and webhook
    // secrets are sealed under this key-encryption key, SEPARATE from PAYMENT_CREDENTIALS_KEK_REF.
    // Carriers need BOTH this and ADMIN_API_PUBLIC_URL (the admin API's public origin, where carriers
    // post status updates); exactly one set refuses boot outside `local` (Ruling 31).
    SHIPPING_CREDENTIALS_KEK_REF: z.string().min(32).optional(),
    // O15 rotation: same contract as PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS, for the carrier key.
    SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS: z.string().min(32).optional(),
    ADMIN_API_PUBLIC_URL: z.string().url().optional(),

    // ── Ad platform credentials (Lead Site Part D1). A merchant's Meta / TikTok / Snap / GA4 server token is
    // sealed with `@platform/secrets`' envelope encryption (alias `ad-platform-credentials`) before it reaches
    // Postgres; this is the key-encryption key reference it is sealed under. Absent ⇒ saving a token answers
    // 503 and nothing is stored (never a stub next to a real database). With the local `NodeCrypto` backend the
    // ref IS the key material (an AES key is derived from it), so treat it like STRIPE_SECRET_KEY and use a
    // value different from PAYMENT_CREDENTIALS_KEK_REF; with a KMS backend it is that KMS's key reference.
    AD_PLATFORM_CREDENTIALS_KEK_REF: z.string().min(32).optional(),

    // ── Tracking ingest (P1.3 / C-07) ──
    /**
     * Mounts the `tracking.event.captured.v1` consumer in the worker. Default `on` (Tracking P2-D2, zero merchant
     * setup): a store that has connected nothing has an EMPTY registry, which is a valid state - its events update
     * the visitor profile and nothing else (no record, no delivery, no retry), and the first connection save is picked
     * up by the registry watcher. Set `off` to stop the consumer (the collector still publishes; the outbox marks
     * those rows delivered unprocessed). The privacy retention (profiles, snapshots, IP/UA redaction) keeps
     * running with it `off`: data written while it was on still ages out.
     */
    TRACKING_INGEST_ENABLED: z
      .string()
      .default("on")
      .transform((v) => v.toLowerCase() === "on" || v.toLowerCase() === "true"),
    /**
     * Registry key of the routing rule set the ingest pipeline resolves against. Configuration,
     * never a compiled-in default (`IngestRuntimeDeps.ruleSetKey`). A store whose registry has destinations but not
     * this rule set (a wrong key) forwards nothing and logs a warning per event (P2-D2: never a retry or a dead
     * letter). The default matches `DEFAULT_RULE_SET_KEY` in `tracking/tracking-registry-seed.ts` and what the ad
     * platform connections write.
     */
    TRACKING_RULE_SET_KEY: z.string().default("tracking.routing.default"),
    /** Registry hot-reload poll interval (`TrackingRegistryWatcher`). */
    TRACKING_REGISTRY_POLL_MS: z.coerce.number().int().positive().default(30_000),
    /**
     * Tracking P1-D3: the secret the storefront SERVER signs `POST /public/tracking/collect` with
     * (HMAC-SHA256 over timestamp + body). The SAME value must be set on the storefront. Absent ⇒ the
     * route answers 503 NOT_CONFIGURED and nothing is collected (fail safe, never a crash).
     */
    TRACKING_EDGE_SECRET: z.string().min(32).optional(),
    /**
     * Tracking P1-D8: path of a MaxMind-format country database (`.mmdb`: GeoLite2-Country, DB-IP Lite) the operator
     * put on disk, for `countryDetected` on collected events. Unset ⇒ geo is off (no failure); a missing or corrupt
     * file ⇒ geo is off and one warning is logged. Never downloaded at runtime; no licence key in the repository.
     */
    TRACKING_GEO_DB_PATH: z.string().min(1).optional(),
    /** Milliseconds between delivery-retry sweeps in the worker (durable per-destination retry, P1-D2). */
    TRACKING_RETRY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(1_000).default(60_000),
    /**
     * Milliseconds between tracking privacy-retention passes in the worker (P1-D10): anonymous visitor profiles are
     * deleted 400 days after last seen, and IP/user agent are removed from event records older than 90 days.
     * Default 6 h; each pass is idempotent and bounded.
     */
    TRACKING_RETENTION_INTERVAL_MS: z.coerce.number().int().min(60_000).default(21_600_000),
    /**
     * Requests per minute, per shop, that `POST /public/tracking/collect` may make. Its own bucket: page views must
     * never use up the shared public one (`RATE_LIMIT_PER_MINUTE`) that catalog, cart and checkout calls draw on.
     * Optional; an unusable value falls back to the default with a warning (see `sanitizeTrackingEnv`).
     */
    TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(3_000),
    /**
     * Wave 3b-1b-1: milliseconds between the worker's shipment-commit reconciler ticks (it also runs once at start). The
     * reconciler re-attempts marked dispatches whose stock was never settled (a lost/discarded event). Floor one minute,
     * default ten; an unusable value falls back to the default with a warning (see `sanitizeTrackingEnv`).
     */
    SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS: z.coerce.number().int().min(60_000).default(600_000),

    // ── H-3 (G-SEC-2) cloud KMS / HSM / Vault + threat-intel provider selection ──
    /** Which KMS/crypto provider backs Security's key operations (default `local` = node:crypto). */
    SECURITY_KMS_PROVIDER: z.enum(["local", "vault", "aws", "gcp", "azure"]).default("local"),
    /** Comma-separated threat-intel feeds to fan out (empty ⇒ the offline reference feed only). */
    SECURITY_THREAT_PROVIDERS: z.string().default(""),
    /** Optional HSM provider for hardware-backed signing (`none` disables it). */
    SECURITY_HSM_PROVIDER: z.enum(["none", "pkcs11", "cloudhsm", "yubihsm"]).default("none"),

    /** HashiCorp Vault Transit. */
    VAULT_ADDR: z.string().url().optional(),
    VAULT_TOKEN: z.string().optional(),
    VAULT_TRANSIT_MOUNT: z.string().default("transit"),
    VAULT_NAMESPACE: z.string().optional(),

    /** AWS KMS (SigV4). */
    AWS_REGION: z.string().optional(),
    AWS_KMS_KEY_ID: z.string().optional(),
    AWS_ACCESS_KEY_ID: z.string().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().optional(),
    AWS_SESSION_TOKEN: z.string().optional(),

    /** Google Cloud KMS (bearer token via workload identity). */
    GCP_KMS_KEY_RESOURCE: z.string().optional(),
    GCP_KMS_ACCESS_TOKEN: z.string().optional(),

    /** Azure Key Vault (OAuth2 client-credentials). */
    AZURE_KEYVAULT_URL: z.string().url().optional(),
    AZURE_KEYVAULT_KEY_NAME: z.string().optional(),
    AZURE_OAUTH_TOKEN_URL: z.string().url().optional(),
    AZURE_OAUTH_CLIENT_ID: z.string().optional(),
    AZURE_OAUTH_CLIENT_SECRET: z.string().optional(),
    AZURE_OAUTH_SCOPE: z.string().default("https://vault.azure.net/.default"),

    /** Threat-intel feed credentials (each consumed only when the feed is selected). */
    THREAT_ABUSEIPDB_API_KEY: z.string().optional(),
    THREAT_VIRUSTOTAL_API_KEY: z.string().optional(),
    THREAT_OTX_API_KEY: z.string().optional(),
    THREAT_CLOUDFLARE_ACCOUNT_ID: z.string().optional(),
    THREAT_CLOUDFLARE_API_TOKEN: z.string().optional(),
    THREAT_CROWDSTRIKE_TOKEN_URL: z.string().url().optional(),
    THREAT_CROWDSTRIKE_CLIENT_ID: z.string().optional(),
    THREAT_CROWDSTRIKE_CLIENT_SECRET: z.string().optional(),
    THREAT_CROWDSTRIKE_API_BASE: z.string().url().default("https://api.crowdstrike.com"),
    THREAT_DEFENDER_TOKEN_URL: z.string().url().optional(),
    THREAT_DEFENDER_CLIENT_ID: z.string().optional(),
    THREAT_DEFENDER_CLIENT_SECRET: z.string().optional(),
    THREAT_DEFENDER_SCOPE: z.string().optional(),
    THREAT_DEFENDER_API_BASE: z.string().url().optional(),

    /** HSM (PKCS#11 module path + per-target config; the native module lives in the deployment image). */
    HSM_PKCS11_MODULE: z.string().optional(),
    HSM_CLOUDHSM_CLUSTER_ID: z.string().optional(),
    HSM_YUBIHSM_CONNECTOR_URL: z.string().url().optional(),

    // ── P2.0.2 runtime security completion — provisioning + zero-trust enforcement activation ──
    /**
     * Activates the Security runtime provisioning fleet (P2.0.2/A,D,E): the principal-provisioning
     * consumer (Identity events → `RegisterPrincipal`/`AssignRole`) and the startup policy/role/tenant
     * bootstrap (B). Default `off` ⇒ zero behaviour change. Enable this FIRST so the Security store is
     * populated before enforcement (below) is switched on — enforcement fails closed against an empty store.
     */
    SECURITY_PRINCIPAL_PROVISIONING: z
      .string()
      .default("off")
      .transform((v) => v.toLowerCase() === "on" || v.toLowerCase() === "true"),
    /**
     * Mounts `SecurityPermissionGuard` as the HTTP authorization point (P2.0.2/C): every protected
     * request runs `EvaluateAccess` (authn → threat → risk → device → policy → RBAC/ABAC → step-up →
     * WORM audit). Default `off` ⇒ the existing `AdminGuard` + Keto path stays the enforcement point, so
     * production is never bricked. When `on`, the runtime REQUIRES the Prisma-backed Security context to
     * build (fail-closed at boot; never falls open). Enable only after provisioning has seeded the store.
     */
    SECURITY_ZERO_TRUST_ENFORCEMENT: z
      .string()
      .default("off")
      .transform((v) => v.toLowerCase() === "on" || v.toLowerCase() === "true"),
    /**
     * Lifetime (seconds) of a **federated session mirror** — the Security session established on first
     * sight of an upstream IdP session id (ADR-0031, P2.0.3). Keep it at or below the Kratos session
     * lifetime: the mirror expiring only forces a re-federation on the next request, whereas a mirror
     * outliving its upstream session would keep honouring a login the IdP has already ended.
     */
    SECURITY_SESSION_MIRROR_TTL_SECONDS: z.coerce.number().int().positive().default(3600),

    // ── OpenTelemetry (P2.0.1 runtime activation of the existing @platform/observability SDK) ──
    /** Base OTel service name; each entrypoint suffixes its role (`-api`/`-worker`/`-scheduler`). */
    OTEL_SERVICE_NAME: z.string().default("morbeh-runtime"),
    /** OTLP collector endpoint; when set, traces/metrics export there (else the SDK's own default). */
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().url().optional(),
    /** Enable trace export. Off by default so local/tests never attempt to reach a collector. */
    OTEL_TRACES_ENABLED: z
      .string()
      .default("false")
      .transform((v) => v.toLowerCase() === "true"),
    /** Enable metric export (feeds the OTel-sourced security dashboards). Off by default. */
    OTEL_METRICS_ENABLED: z
      .string()
      .default("false")
      .transform((v) => v.toLowerCase() === "true"),
  })
  .superRefine((cfg, ctx) => {
    // H-2 (G-SEC-4): live identity binding (Keto relation-tuple sync + Kratos identity/session) is
    // mandatory outside `local` — the security enforcement sync must not silently no-op in production.
    if (cfg.AUTH_MODE === "ory") {
      for (const key of ["KETO_WRITE_URL", "KRATOS_PUBLIC_URL", "KRATOS_ADMIN_URL"] as const) {
        if (cfg.APP_ENV !== "local" && cfg[key] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required unless APP_ENV=local (Ory identity binding, H-2).`,
          });
        }
      }
    } else {
      for (const key of ["AUTH_SIGNING_KEY", "AUTH_ISSUER_URL"] as const) {
        if (cfg[key] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${key} is required when AUTH_MODE=native (Plan 1B-2).`,
          });
        }
      }
    }
    if (
      (cfg.BOOTSTRAP_OWNER_EMAIL === undefined) !==
      (cfg.BOOTSTRAP_OWNER_PASSWORD === undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["BOOTSTRAP_OWNER_PASSWORD"],
        message: "BOOTSTRAP_OWNER_EMAIL and BOOTSTRAP_OWNER_PASSWORD must be set together.",
      });
    }
    if (cfg.EXPOSE_API_DIAGNOSTICS === true && cfg.APP_ENV !== "local") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["EXPOSE_API_DIAGNOSTICS"],
        message:
          "EXPOSE_API_DIAGNOSTICS=true is only allowed with APP_ENV=local (G-82): outside it the spec, docs, readiness detail and metrics must stay closed.",
      });
    }
    // P2.0.2 (C): zero-trust HTTP enforcement fails closed against an unpopulated Security store, so it
    // must not be enabled without the provisioning fleet that seeds principals/roles/policies (A,B,D,E).
    if (cfg.SECURITY_ZERO_TRUST_ENFORCEMENT && !cfg.SECURITY_PRINCIPAL_PROVISIONING) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SECURITY_ZERO_TRUST_ENFORCEMENT"],
        message:
          "SECURITY_ZERO_TRUST_ENFORCEMENT requires SECURITY_PRINCIPAL_PROVISIONING=on (enforcement fails closed against an unprovisioned store).",
      });
    }
    // The Postgres transport IS the outbox relay: with the relay off nothing would be delivered at all,
    // and the scheduler's prune job would take its CDC branch for a table no CDC is reading.
    if (cfg.EVENT_TRANSPORT === "postgres" && !cfg.OUTBOX_RELAY_ENABLED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["OUTBOX_RELAY_ENABLED"],
        message:
          "EVENT_TRANSPORT=postgres requires OUTBOX_RELAY_ENABLED=true: under this transport the outbox relay is the only thing that delivers events.",
      });
    }
    // (Tracking ingest under EVENT_TRANSPORT=postgres is supported since Tracking P1/T1: the runtime
    // API's `POST /public/tracking/collect` appends `tracking.event.captured.v1` to the outbox, so
    // the relay can deliver it. The former refusal of that combination is gone on purpose.)
    // H-01: `buildSecurityHttpGuard` (apps/runtime/src/security/wire-security-runtime.ts) is not called
    // by any entrypoint — api.ts still authorizes every request through AdminGuard + Keto. Accepting this
    // flag would tell an operator that zero-trust enforcement ("authn → threat → risk → device → policy →
    // RBAC/ABAC → step-up → WORM audit") is active when nothing has changed. Refuse it until the guard is
    // actually mounted in an entrypoint, converting silent no-op into an explicit boot error. Remove this
    // clause in the sprint that mounts the guard.
    if (cfg.SECURITY_ZERO_TRUST_ENFORCEMENT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["SECURITY_ZERO_TRUST_ENFORCEMENT"],
        message:
          "SECURITY_ZERO_TRUST_ENFORCEMENT=on is not supported yet: buildSecurityHttpGuard is not " +
          "mounted in any entrypoint (apps/runtime/src/{api,worker,scheduler}.ts). Enabling it has no " +
          "effect on request authorization today; AdminGuard + Keto remains the enforcement point.",
      });
    }
    // H-3 (G-SEC-2): the selected cloud KMS / HSM / threat providers must be fully configured — a
    // half-configured provider fails closed at startup rather than silently degrading cryptography.
    const requireKeys = (keys: readonly (keyof typeof cfg)[], why: string): void => {
      for (const key of keys) {
        if (cfg[key] === undefined || cfg[key] === "") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: `${String(key)} is required when ${why}.`,
          });
        }
      }
    };
    const kmsRequired: Record<string, readonly (keyof typeof cfg)[]> = {
      vault: ["VAULT_ADDR", "VAULT_TOKEN"],
      aws: ["AWS_REGION", "AWS_KMS_KEY_ID", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      gcp: ["GCP_KMS_KEY_RESOURCE", "GCP_KMS_ACCESS_TOKEN"],
      azure: [
        "AZURE_KEYVAULT_URL",
        "AZURE_KEYVAULT_KEY_NAME",
        "AZURE_OAUTH_TOKEN_URL",
        "AZURE_OAUTH_CLIENT_ID",
        "AZURE_OAUTH_CLIENT_SECRET",
      ],
    };
    if (cfg.SECURITY_KMS_PROVIDER !== "local")
      requireKeys(
        kmsRequired[cfg.SECURITY_KMS_PROVIDER] ?? [],
        `SECURITY_KMS_PROVIDER=${cfg.SECURITY_KMS_PROVIDER}`,
      );

    const threatRequired: Record<string, readonly (keyof typeof cfg)[]> = {
      abuseipdb: ["THREAT_ABUSEIPDB_API_KEY"],
      virustotal: ["THREAT_VIRUSTOTAL_API_KEY"],
      "alienvault-otx": ["THREAT_OTX_API_KEY"],
      cloudflare: ["THREAT_CLOUDFLARE_ACCOUNT_ID", "THREAT_CLOUDFLARE_API_TOKEN"],
      crowdstrike: [
        "THREAT_CROWDSTRIKE_TOKEN_URL",
        "THREAT_CROWDSTRIKE_CLIENT_ID",
        "THREAT_CROWDSTRIKE_CLIENT_SECRET",
      ],
      "microsoft-defender": [
        "THREAT_DEFENDER_TOKEN_URL",
        "THREAT_DEFENDER_CLIENT_ID",
        "THREAT_DEFENDER_CLIENT_SECRET",
        "THREAT_DEFENDER_API_BASE",
      ],
    };
    for (const feed of cfg.SECURITY_THREAT_PROVIDERS.split(",")
      .map((f) => f.trim())
      .filter((f) => f.length > 0)) {
      if (!(feed in threatRequired)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["SECURITY_THREAT_PROVIDERS"],
          message: `unknown threat provider '${feed}'.`,
        });
        continue;
      }
      requireKeys(threatRequired[feed] ?? [], `SECURITY_THREAT_PROVIDERS includes '${feed}'`);
    }

    if (cfg.SECURITY_HSM_PROVIDER !== "none") {
      requireKeys(["HSM_PKCS11_MODULE"], `SECURITY_HSM_PROVIDER=${cfg.SECURITY_HSM_PROVIDER}`);
      if (cfg.SECURITY_HSM_PROVIDER === "cloudhsm")
        requireKeys(["HSM_CLOUDHSM_CLUSTER_ID"], "SECURITY_HSM_PROVIDER=cloudhsm");
      if (cfg.SECURITY_HSM_PROVIDER === "yubihsm")
        requireKeys(["HSM_YUBIHSM_CONNECTOR_URL"], "SECURITY_HSM_PROVIDER=yubihsm");
    }
  });

export type RuntimeConfig = z.infer<typeof schema>;

/**
 * O15: a `*_KEK_REF_PREVIOUS` only makes sense next to the current key it is being rotated to, and must
 * differ from it. A stray one (current missing, or the same value) is a harmless operator slip while
 * rotating, not a reason to take the API down (production incident 2026-11-27): it is dropped from the
 * config so composition never sees it, with ONE warning per variable that names variables, never values.
 */
const ROTATION_PAIRS = [
  ["PAYMENT_CREDENTIALS_KEK_REF", "PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS"],
  ["SHIPPING_CREDENTIALS_KEK_REF", "SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS"],
] as const;

function dropUnusablePreviousKeys(config: RuntimeConfig): RuntimeConfig {
  const result = { ...config };
  for (const [current, previous] of ROTATION_PAIRS) {
    const previousValue = config[previous];
    if (previousValue === undefined) continue;
    if (config[current] === undefined) {
      logger.warn(`${previous} ignored: ${current} is not set`);
      result[previous] = undefined;
    } else if (previousValue === config[current]) {
      logger.warn(`${previous} ignored: it equals ${current}, so there is nothing to rotate`);
      result[previous] = undefined;
    }
  }
  return result;
}

/**
 * Release hardening, the same lesson as O15 (production incident 2026-11-27: a mis-set key made a config guard throw
 * at boot and the API returned 502): the variables that only switch an OPTIONAL tracking feature on must never be
 * able to take the process down. A secret that is empty or shorter than 32 characters, an empty path, or an
 * interval/limit that is not a whole number at or above its floor is treated as UNSET: the feature stays off (collect
 * answers 503 NOT_CONFIGURED, ad-platform token saves answer 503) or runs at its default, and ONE warning names the
 * variable and the rule, never the value. An all-whitespace secret counts as unusable too (it passes a length check
 * but `KeyAliasRegistry` refuses it at construction); a usable secret is never trimmed. Variables that existed before
 * this release keep their strict validation.
 */
const OPTIONAL_TRACKING_SECRETS = [
  "TRACKING_EDGE_SECRET",
  "AD_PLATFORM_CREDENTIALS_KEK_REF",
] as const;
const MIN_TRACKING_SECRET_LENGTH = 32;
const OPTIONAL_TRACKING_INTEGERS = [
  { name: "TRACKING_RETRY_SWEEP_INTERVAL_MS", min: 1_000, fallback: 60_000 },
  { name: "TRACKING_RETENTION_INTERVAL_MS", min: 60_000, fallback: 21_600_000 },
  { name: "TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE", min: 1, fallback: 3_000 },
  // Not a tracking variable, but the same rule: a mis-set optional interval must not take the worker down at boot.
  { name: "SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS", min: 60_000, fallback: 600_000 },
] as const;

function sanitizeTrackingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of OPTIONAL_TRACKING_SECRETS) {
    const value = clean[name];
    if (value === undefined) continue;
    // All-whitespace is long enough for the schema but unusable: `KeyAliasRegistry.set` refuses a blank key
    // reference and would throw inside `buildRuntimeCore`, and a blank edge secret can never verify a signature.
    // It is dropped here, before parsing and construction. A usable value is NEVER trimmed or altered: its exact
    // bytes are the key material.
    if (value !== "" && value.trim() === "") {
      logger.warn(
        `${name} ignored: it must contain a non-blank value (it is only whitespace); the feature stays off until a valid value is set`,
      );
      delete clean[name];
      continue;
    }
    if (value.length >= MIN_TRACKING_SECRET_LENGTH) continue;
    logger.warn(
      `${name} ignored: it must be at least ${MIN_TRACKING_SECRET_LENGTH} characters (it is ${
        value === "" ? "empty" : "shorter"
      }); the feature stays off until a valid value is set`,
    );
    delete clean[name];
  }
  if (clean["TRACKING_GEO_DB_PATH"] === "") {
    logger.warn(
      "TRACKING_GEO_DB_PATH ignored: it must be a file path (it is empty); country detection stays off",
    );
    delete clean["TRACKING_GEO_DB_PATH"];
  }
  for (const { name, min, fallback } of OPTIONAL_TRACKING_INTEGERS) {
    const value = clean[name];
    if (value === undefined) continue;
    const number = value.trim() === "" ? Number.NaN : Number(value);
    if (Number.isInteger(number) && number >= min) continue;
    logger.warn(
      `${name} ignored: it must be a whole number of at least ${min}; using the default ${fallback}`,
    );
    delete clean[name];
  }
  return clean;
}

/**
 * Same lesson as O15 for the listen address: a typo must not stop the API from booting. An empty value is
 * unset; a value that is not an IPv4/IPv6 literal (a hostname, "localhost", a URL) is dropped with ONE warning
 * naming the variable and the rule, and the 0.0.0.0 default applies. The bad value itself is never logged.
 */
function sanitizeListenHost(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const raw = env["API_LISTEN_HOST"];
  if (raw === undefined) return env;
  const value = raw.trim();
  const clean: NodeJS.ProcessEnv = { ...env };
  if (value === "") {
    delete clean["API_LISTEN_HOST"];
  } else if (isIP(value) === 0) {
    logger.warn(
      "API_LISTEN_HOST ignored: it must be an IPv4 or IPv6 address (for example 0.0.0.0 or ::); using the default 0.0.0.0",
    );
    delete clean["API_LISTEN_HOST"];
  } else {
    clean["API_LISTEN_HOST"] = value;
  }
  return clean;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const parsed = schema.safeParse(sanitizeListenHost(sanitizeTrackingEnv(env)));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid runtime configuration: ${issues}`);
  }
  return dropUnusablePreviousKeys(parsed.data);
}
