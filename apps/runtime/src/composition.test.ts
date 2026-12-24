import { describe, expect, it, vi } from "vitest";
import { InMemoryEmailConnectionVault } from "@platform/notifications";
import type { Database } from "@platform/db";
import type { PaymentController } from "@platform/payments";
import { loadRuntimeConfig } from "./config";
import {
  buildPaymentCapturedRuntime,
  buildRuntimeCore,
  isMfaConfigured,
  PrismaPaymentsPortAdapter,
  PrismaPaymentVerificationAdapter,
  PrismaRefundVerificationAdapter,
} from "./composition";
import { buildEmailConnectionVault } from "./email-wiring";
import { buildJobs, startJobLoop } from "./scheduler";
import {
  assertProductionCarriersConfigured,
  assertProductionDunningNotificationsConfigured,
  assertProductionIntegrationPortsConfigured,
  assertProductionLicensingBillingConfigured,
  assertProductionObjectStorageConfigured,
  assertProductionPaymentProviderConfigured,
  assertProductionEmailVaultConfigured,
  startApi,
} from "./api";
import { InMemoryObjectStorage, StorageServiceObjectStorage } from "@platform/media";
import {
  InMemoryTotpMfaProvider,
  MapMfaProviderResolver,
  NodeCrypto,
  TotpMfaProvider,
} from "@platform/security";
import { isPaymobRegion, PaymobPaymentProvider } from "@platform/psp-paymob";
import { StripePaymentProvider } from "@platform/psp-stripe";
import { InMemoryPaymentsAdapter, PlatformBillingPaymentsAdapter } from "@platform/licensing";
import type { PaymentProvider } from "@platform/contracts";
import type { PaymentCredentialVault, ProviderRegistration } from "@platform/payments";
import type { CarrierCredentialVault } from "@platform/shipping";
import { logger as moduleLogger, type Logger } from "@platform/utils";
import { RedisClaimLedger } from "@platform/redis";

const validEnv = {
  APP_ENV: "local",
  DATABASE_URL: "postgresql://lumo:lumo@localhost:5432/lumo",
  REDIS_URL: "redis://localhost:6379",
  KAFKA_BROKERS: "localhost:19092",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  KETO_WRITE_URL: "https://keto.morbeh.local:4467",
  KRATOS_PUBLIC_URL: "https://kratos.morbeh.local:4433",
  KRATOS_ADMIN_URL: "https://kratos.morbeh.local:4434",
} as NodeJS.ProcessEnv;

describe("runtime configuration (the ONLY process.env reader)", () => {
  it("parses a valid environment with typed defaults", () => {
    const config = loadRuntimeConfig(validEnv);
    expect(config.TENANT_DEFAULT_ID).toBe("tenant-local");
    expect(config.RATE_LIMIT_PER_MINUTE).toBe(300);
    expect(config.OUTBOX_RETENTION_DAYS).toBe(7);
  });

  it("rejects a missing database url with a field-named error", () => {
    expect(() => loadRuntimeConfig({ ...validEnv, DATABASE_URL: undefined })).toThrow(
      /DATABASE_URL/,
    );
  });

  // Phase A.13 (Task 1/2): DATABASE_POOL_MAX/DATABASE_CONNECT_TIMEOUT_MS/DATABASE_STATEMENT_TIMEOUT_MS
  // used to be entirely absent from this schema — `buildRuntimeCore` built its PrismaClient from an
  // object missing these fields (silenced by an unsafe `as` cast), so they were unconfigurable for the
  // actual production runtime even though `@platform/config/server`'s equivalent schema validated them.
  it("defaults DATABASE_POOL_MAX/DATABASE_CONNECT_TIMEOUT_MS/DATABASE_STATEMENT_TIMEOUT_MS when unset", () => {
    const config = loadRuntimeConfig(validEnv);
    expect(config.DATABASE_POOL_MAX).toBe(10);
    expect(config.DATABASE_CONNECT_TIMEOUT_MS).toBe(10_000);
    expect(config.DATABASE_STATEMENT_TIMEOUT_MS).toBe(30_000);
  });

  it("lets explicit env override the database pool/timeout defaults", () => {
    const config = loadRuntimeConfig({
      ...validEnv,
      DATABASE_POOL_MAX: "20",
      DATABASE_CONNECT_TIMEOUT_MS: "5000",
      DATABASE_STATEMENT_TIMEOUT_MS: "15000",
    });
    expect(config.DATABASE_POOL_MAX).toBe(20);
    expect(config.DATABASE_CONNECT_TIMEOUT_MS).toBe(5_000);
    expect(config.DATABASE_STATEMENT_TIMEOUT_MS).toBe(15_000);
  });

  it("rejects a non-positive DATABASE_POOL_MAX", () => {
    expect(() => loadRuntimeConfig({ ...validEnv, DATABASE_POOL_MAX: "0" })).toThrow(
      /DATABASE_POOL_MAX/,
    );
  });

  it("REJECTS SECURITY_ZERO_TRUST_ENFORCEMENT=on — buildSecurityHttpGuard is not mounted in any entrypoint (H-01)", () => {
    expect(() =>
      loadRuntimeConfig({
        ...validEnv,
        SECURITY_ZERO_TRUST_ENFORCEMENT: "on",
        SECURITY_PRINCIPAL_PROVISIONING: "on",
      }),
    ).toThrow(/SECURITY_ZERO_TRUST_ENFORCEMENT=on is not supported yet/);
  });
});

describe("composition root (lazy clients — graph builds without any Docker runtime)", () => {
  it("builds the full core graph side-effect-free", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.authenticator).toBeDefined();
    expect(core.rateLimiter).toBeDefined();
    expect(core.idempotencyKeys).toBeDefined();
    expect(core.distributedLock).toBeDefined();
  });

  it("composes the production lead claim ledger on the Redis client (Lead Site Part C)", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.leadEmissionLedger).toBeInstanceOf(RedisClaimLedger);
  });

  it("REQUIRES a JWKS issuer — no fake identity provider exists (D-048)", () => {
    expect(() =>
      buildRuntimeCore(loadRuntimeConfig({ ...validEnv, AUTH_JWKS_URL: undefined })),
    ).toThrow(/AUTH_JWKS_URL/);
  });

  it("FAILS CLOSED outside local when Keto is not configured", () => {
    expect(() =>
      buildRuntimeCore(loadRuntimeConfig({ ...validEnv, APP_ENV: "production" })),
    ).toThrow(/KETO_READ_URL/);
  });

  it("no longer refuses TENANT_MODE=multi at composition — the API and worker each guard their own path (T10.4)", () => {
    // The blanket refusal moved: createAdminHttpApi asserts per-request resolution, startWorker
    // refuses until G-64. See tenant-mode-guard.test.ts for both. Composition itself just builds.
    expect(() =>
      buildRuntimeCore(loadRuntimeConfig({ ...validEnv, TENANT_MODE: "multi" })),
    ).not.toThrow();
  });

  it("composes the production payment-captured consumer graph (worker slice)", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    const runtime = buildPaymentCapturedRuntime(core);
    expect(runtime.topic).toBe("payments.payment_intent.captured.v1");
    expect(runtime.consumerGroup).toBe("orders.payment-captured");
    expect(runtime.isRunning).toBe(false); // built, not started — start() needs the broker
  });

  it("registers postgres + redis health checks on the core registry, reporting unhealthy when they're unreachable", async () => {
    // Phase A.20 (Task 8): `validEnv` points at the shared dev-Docker postgres/redis
    // (localhost:5432/6379) — this assertion used to rely on nothing actually being there, which
    // held for the project's entire prior history (Docker/Postgres was broken) but is now false
    // once real infrastructure is running (see PHASE_A19_REAL_POSTGRESQL_VALIDATION_REPORT.md
    // §10). The health check itself was never broken — it correctly reports real reachability.
    // This test's actual contract is "unreachable infra reports unhealthy," which needs a
    // deliberately-unreachable target (port 1 refuses connections immediately) so it holds
    // regardless of whether Docker happens to be running on the host.
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        DATABASE_URL: "postgresql://lumo:lumo@127.0.0.1:1/lumo",
        REDIS_URL: "redis://127.0.0.1:1",
      }),
    );
    const report = await core.health.run();
    expect(report.components.map((c) => c.name)).toEqual(
      expect.arrayContaining(["postgres", "redis"]),
    );
    expect(report.status).toBe("unhealthy"); // both probes fail to connect
  });

  it("resolves InMemoryObjectStorage when no S3 config is present (M2-2) — unchanged prior behavior", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.objectStorage).toBeInstanceOf(InMemoryObjectStorage);
  });

  it("resolves the real StorageServiceObjectStorage once S3 endpoint + credentials are configured (M2-2)", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        S3_ENDPOINT: "http://localhost:9000",
        S3_ACCESS_KEY_ID: "minioadmin",
        S3_SECRET_ACCESS_KEY: "minioadmin",
      }),
    );
    expect(core.objectStorage).toBeInstanceOf(StorageServiceObjectStorage);
  });

  it("resolves a real TotpMfaProvider unconditionally (C2-4) — no external credentials needed, unlike Stripe/S3", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.mfaProviders.get("totp")).toBeInstanceOf(TotpMfaProvider);
  });

  it("mfaConfigured (Wave 1e) is true only with the real TotpMfaProvider AND MFA_TOTP_KEY", () => {
    const withoutKey = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(withoutKey.mfaProviders.get("totp")).toBeInstanceOf(TotpMfaProvider);
    expect(withoutKey.mfaConfigured).toBe(false);

    const withKey = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, MFA_TOTP_KEY: "k".repeat(32) }),
    );
    expect(withKey.mfaConfigured).toBe(true);
  });

  it("staffTwoStepRequired (Wave 1f) follows STAFF_TWO_STEP: required by default, off with optional", () => {
    expect(buildRuntimeCore(loadRuntimeConfig(validEnv)).staffTwoStepRequired).toBe(true);
    expect(
      buildRuntimeCore(loadRuntimeConfig({ ...validEnv, STAFF_TWO_STEP: "optional" }))
        .staffTwoStepRequired,
    ).toBe(false);
  });

  it("isMfaConfigured refuses the in-memory reference provider even when the key is set", () => {
    const key = { MFA_TOTP_KEY: "k".repeat(32) };
    const reference = new MapMfaProviderResolver([new InMemoryTotpMfaProvider()]);
    expect(isMfaConfigured(reference, key)).toBe(false);
    const real = new MapMfaProviderResolver([
      new TotpMfaProvider(
        new NodeCrypto(),
        { now: () => new Date() },
        { keyRef: key.MFA_TOTP_KEY },
      ),
    ]);
    expect(isMfaConfigured(real, key)).toBe(true);
    expect(isMfaConfigured(real, { MFA_TOTP_KEY: undefined })).toBe(false);
  });

  it("resolves paymentProvider=undefined when no Stripe config is present (C2-2) — unchanged prior behavior", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.paymentProvider).toBeUndefined();
  });

  it("resolves the real StripePaymentProvider once STRIPE_SECRET_KEY + STRIPE_WEBHOOK_SECRET are configured (C2-2)", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        STRIPE_SECRET_KEY: "sk_test_123",
        STRIPE_WEBHOOK_SECRET: "whsec_test_123",
      }),
    );
    expect(core.paymentProvider).toBeInstanceOf(StripePaymentProvider);
  });
});

describe("carrier composition (Ruling 31)", () => {
  const kek = "k".repeat(32);

  it("both set → bosta registered with a real vault", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        SHIPPING_CREDENTIALS_KEK_REF: kek,
        ADMIN_API_PUBLIC_URL: "https://api.example.com/",
      }),
    );
    expect(core.carrierRegistrations.map((r) => r.key)).toEqual(["bosta"]);
    expect(core.carrierRegistrations[0]?.webhookUrl).toBe(
      "https://api.example.com/api/v1/public/shipping/webhook/bosta",
    );
    expect(core.carrierCredentialVault?.backing).toBe("real");
  });

  it("neither → no registrations, vault undefined", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.carrierRegistrations).toEqual([]);
    expect(core.carrierCredentialVault).toBeUndefined();
  });

  it("only the KEK set → no registration (half-configured is the guard's job)", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, SHIPPING_CREDENTIALS_KEK_REF: kek }),
    );
    expect(core.carrierRegistrations).toEqual([]);
  });
});

describe("assertProductionCarriersConfigured", () => {
  const realVault = { backing: "real" } as unknown as CarrierCredentialVault;
  const stubVault = { backing: "stub" } as unknown as CarrierCredentialVault;
  const both = {
    kekConfigured: true,
    webhookBaseConfigured: true,
    webhookBaseUrl: "https://api.x.com",
    vault: realVault,
  };
  const neither = {
    kekConfigured: false,
    webhookBaseConfigured: false,
    webhookBaseUrl: undefined,
    vault: undefined,
  };

  it("half-configured refuses outside local and warns in local", () => {
    const kekOnly = { ...neither, kekConfigured: true, vault: realVault };
    expect(() => assertProductionCarriersConfigured("production", kekOnly)).toThrow(
      "carriers are half-configured: set both SHIPPING_CREDENTIALS_KEK_REF and ADMIN_API_PUBLIC_URL, or neither (Ruling 31)",
    );
    const urlOnly = { ...neither, webhookBaseConfigured: true, webhookBaseUrl: "https://a.b" };
    expect(() => assertProductionCarriersConfigured("production", urlOnly)).toThrow(
      /half-configured/,
    );
    const warn = vi.spyOn(moduleLogger, "warn").mockImplementation(() => undefined);
    expect(() => assertProductionCarriersConfigured("local", kekOnly)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("half-configured"));
    warn.mockRestore();
  });

  it("a stub vault is refused", () => {
    expect(() =>
      assertProductionCarriersConfigured("production", { ...both, vault: stubVault }),
    ).toThrow(/in-memory/);
  });

  it("neither set passes", () => {
    expect(() => assertProductionCarriersConfigured("production", neither)).not.toThrow();
  });

  it("both set with a real vault and https passes", () => {
    expect(() => assertProductionCarriersConfigured("production", both)).not.toThrow();
  });

  it("an http:// origin is refused outside local (F13) and warns in local", () => {
    const http = { ...both, webhookBaseUrl: "http://api.x.com" };
    expect(() => assertProductionCarriersConfigured("production", http)).toThrow(
      "ADMIN_API_PUBLIC_URL must use https outside local (preflight F13)",
    );
    const warn = vi.spyOn(moduleLogger, "warn").mockImplementation(() => undefined);
    expect(() => assertProductionCarriersConfigured("local", http)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("https"));
    warn.mockRestore();
  });
});

describe("api entrypoint", () => {
  it("no longer fails on MFA (C2-4 closed) — buildRuntimeCore's default composition now resolves a real TotpMfaProvider unconditionally, not just in local", async () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv)); // local composition
    const prodConfig = loadRuntimeConfig({
      ...validEnv,
      APP_ENV: "production",
      KETO_READ_URL: "https://keto.morbeh.local",
    });
    // The remaining 5 guards (no Stripe/Licensing/S3/tax-shipping/SignupEmail adapters wired)
    // still reject — this proves specifically that MFA is no longer among the reasons, not that
    // boot succeeds.
    await expect(startApi(prodConfig, core)).rejects.not.toThrow(/MfaProviderResolver/);
  });

  it("G0-4 (launch-readiness review): a fresh non-local boot names EVERY failed guard in one error, not just the first", async () => {
    // The default local composition core has no production PSP/Licensing/ObjectStorage/
    // integration-port adapters wired at all, and dunning notifications have no real
    // delivery path anywhere (T14.5, unconditional) — every one of the 5 still-open guards should
    // fail together. MFA (C2-4) is deliberately absent from this list — closed above.
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    const prodConfig = loadRuntimeConfig({
      ...validEnv,
      APP_ENV: "production",
      KETO_READ_URL: "https://keto.morbeh.local",
    });
    await expect(startApi(prodConfig, core)).rejects.toThrow(/5 production guards failed/);
    await expect(startApi(prodConfig, core)).rejects.toThrow(/PaymentProvider/);
    await expect(startApi(prodConfig, core)).rejects.toThrow(/Licensing/);
    await expect(startApi(prodConfig, core)).rejects.toThrow(/object-storage/);
    await expect(startApi(prodConfig, core)).rejects.toThrow(/still offline in-memory/);
    await expect(startApi(prodConfig, core)).rejects.toThrow(/dunning is enabled/);
  });

  const noPayments = {
    paymentProvider: undefined,
    providerRegistrations: [] as readonly ProviderRegistration[],
    paymentCredentialVault: undefined,
  };
  const realStripe = { createIntent: vi.fn() } as unknown as PaymentProvider;
  const realVault = { backing: "real" } as unknown as PaymentCredentialVault;
  const stubVault = { backing: "stub" } as unknown as PaymentCredentialVault;
  /** Any registered provider that needs per-merchant credentials — the guard reasons about the declared capability, not a name. */
  const credentialed = (
    key: string,
    backing: ProviderRegistration["backing"] = "real",
  ): ProviderRegistration => ({
    key,
    capabilities: {
      settlesAtPayTime: false,
      deliversWebhooks: true,
      requiresMerchantCredentials: true,
      chargesOffSession: false,
    },
    backing,
    credentialFields: ["apiKey"],
    create: () => realStripe,
  });
  const paymobRegistrations = [credentialed("paymob")];

  it("FAILS CLOSED outside local without a production PaymentProvider (V-1) — same shape as the MFA guard, checked independently of it", () => {
    expect(() => assertProductionPaymentProviderConfigured("production", noPayments)).toThrow(
      /PaymentProvider/,
    );
    expect(() => assertProductionPaymentProviderConfigured("production", noPayments)).toThrow(
      /payments\/webhook/,
    );
  });

  it("stays permissive in local (matches the MFA guard's dev-mode behavior)", () => {
    expect(() => assertProductionPaymentProviderConfigured("local", noPayments)).not.toThrow();
  });

  it("stays permissive outside local once a real PaymentProvider is resolved (C2-2)", () => {
    expect(() =>
      assertProductionPaymentProviderConfigured("production", {
        ...noPayments,
        paymentProvider: realStripe,
      }),
    ).not.toThrow();
  });

  it("WP-13: FAILS CLOSED outside local when a provider that needs merchant credentials is composed without a REAL credential vault — absent or stub", () => {
    for (const vault of [undefined, stubVault]) {
      expect(() =>
        assertProductionPaymentProviderConfigured("production", {
          paymentProvider: realStripe,
          providerRegistrations: paymobRegistrations,
          paymentCredentialVault: vault,
        }),
      ).toThrow(/credential vault/);
    }
  });

  it("the guard scales with the registry: EVERY registered provider is checked, and each failure names its provider", () => {
    const failure = () =>
      assertProductionPaymentProviderConfigured("production", {
        paymentProvider: realStripe,
        providerRegistrations: [
          credentialed("alpha"),
          credentialed("bravo", "stub"),
          credentialed("charlie"),
        ],
        paymentCredentialVault: stubVault,
      });

    // A stub-backed registration is refused by name…
    expect(failure).toThrow(/"bravo"/);
    // …and so is every credentialed one lacking a real vault, not just the first.
    expect(failure).toThrow(/"alpha"/);
    expect(failure).toThrow(/"charlie"/);
  });

  it("a registration backed by a stub is refused outside local, whatever it is called", () => {
    expect(() =>
      assertProductionPaymentProviderConfigured("production", {
        paymentProvider: realStripe,
        providerRegistrations: [credentialed("some-new-psp", "stub")],
        paymentCredentialVault: realVault,
      }),
    ).toThrow(/"some-new-psp"/);
  });

  it("WP-13: names BOTH failures at once when Stripe and the Paymob vault are each missing (same aggregated report)", () => {
    const failure = () =>
      assertProductionPaymentProviderConfigured("production", {
        ...noPayments,
        providerRegistrations: paymobRegistrations,
      });
    expect(failure).toThrow(/PaymentProvider/);
    expect(failure).toThrow(/credential vault/);
  });

  it("WP-13: permits Paymob outside local only with a real vault; Paymob absent needs nothing extra", () => {
    expect(() =>
      assertProductionPaymentProviderConfigured("production", {
        paymentProvider: realStripe,
        providerRegistrations: paymobRegistrations,
        paymentCredentialVault: realVault,
      }),
    ).not.toThrow();
    expect(() =>
      assertProductionPaymentProviderConfigured("production", {
        ...noPayments,
        paymentProvider: realStripe,
        paymentCredentialVault: stubVault, // irrelevant while Paymob is not composed
      }),
    ).not.toThrow();
  });

  it("WP-13: a merchant cannot enable a method nothing real backs — the settings use case refuses, so no stub is ever reachable", () => {
    // Proven end to end in apps/admin/src/http/merchant-payments.e2e.test.ts and
    // services/payments (UpdateMerchantPaymentSettings); here we pin the composition side: without
    // PAYMENT_CREDENTIALS_KEK_REF there is no factory at all, so nothing can back Paymob.
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect(core.providerRegistrations).toEqual([]);
    expect(core.paymentCredentialVault).toBeUndefined();
  });

  it("WP-13: with PAYMENT_CREDENTIALS_KEK_REF the factory and a REAL vault are composed together, and the factory builds a per-merchant PaymobPaymentProvider", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PAYMENT_CREDENTIALS_KEK_REF: "k".repeat(40) }),
    );
    expect(core.paymentCredentialVault?.backing).toBe("real");
    const merchant = {
      region: "egy",
      integrationId: 1,
      secretKey: "sk",
      hmacSecret: "hs",
      publicKey: "pk",
    };
    const registration = core.providerRegistrations.find((r) => r.key === "paymob");
    expect(registration?.backing).toBe("real");
    const context = {
      config: { region: merchant.region, integrationId: merchant.integrationId },
      credentials: {
        secretKey: merchant.secretKey,
        hmacSecret: merchant.hmacSecret,
        publicKey: merchant.publicKey,
      },
    };
    const a = registration?.create(context);
    const b = registration?.create(context);
    expect(a).toBeInstanceOf(PaymobPaymentProvider);
    expect(a).not.toBe(b); // one provider per resolution — never a shared instance
    expect(() =>
      registration?.create({ ...context, config: { ...context.config, region: "atlantis" } }),
    ).toThrow(/region/);
  });

  it("WP-13: the Paymob registration accepts exactly the regions the adapter supports (the payments domain no longer carries a list)", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PAYMENT_CREDENTIALS_KEK_REF: "k".repeat(40) }),
    );
    const registration = core.providerRegistrations.find((r) => r.key === "paymob");
    expect(registration?.parseConfig).toBeDefined();
    for (const region of ["egy", "ksa", "uae", "oman", "atlantis", "", "__proto__"]) {
      expect(registration?.parseConfig?.({ region, integrationId: 1 }).ok).toBe(
        isPaymobRegion(region),
      );
    }
    // Declared capabilities: Paymob settles when the customer pays, calls back, needs the
    // merchant's own credentials, and can charge a saved token off-session (the MOTO integration id
    // that needs is per-merchant config, optional; without it a charge is refused before any request).
    expect(registration?.capabilities).toEqual({
      settlesAtPayTime: true,
      deliversWebhooks: true,
      requiresMerchantCredentials: true,
      chargesOffSession: true,
    });
    expect(registration?.credentialFields).toEqual(["secretKey", "hmacSecret", "publicKey"]);
  });

  // WP-14: the guard used to assert "always missing" (no real adapter existed). A real
  // `PlatformBillingPaymentsAdapter` now can exist, so — exactly like
  // `assertProductionPaymentProviderConfigured` — "configured" must be told apart from "not".
  const noBilling = { platformBillingPayments: undefined };
  const realBilling = {
    platformBillingPayments: new PlatformBillingPaymentsAdapter({ provider: realStripe }),
  };
  const stubBilling = { platformBillingPayments: new InMemoryPaymentsAdapter() };

  it("FAILS CLOSED outside local without a platform billing PSP (M2-3 / WP-14)", () => {
    expect(() => assertProductionLicensingBillingConfigured("production", noBilling)).toThrow(
      /Licensing/,
    );
    expect(() => assertProductionLicensingBillingConfigured("production", noBilling)).toThrow(
      /PLATFORM_BILLING_STRIPE_SECRET_KEY/,
    );
  });

  it("FAILS CLOSED outside local when the payments adapter is the always-collects stub — a stub that 'collects' must be impossible", () => {
    expect(() => assertProductionLicensingBillingConfigured("production", stubBilling)).toThrow(
      /not a real/,
    );
    expect(() => assertProductionLicensingBillingConfigured("staging", stubBilling)).toThrow(
      /Licensing/,
    );
  });

  it("passes outside local once the real platform billing adapter is composed", () => {
    expect(() =>
      assertProductionLicensingBillingConfigured("production", realBilling),
    ).not.toThrow();
  });

  it("stays permissive in local (matches the PaymentProvider guard's dev-mode behavior)", () => {
    expect(() => assertProductionLicensingBillingConfigured("local", noBilling)).not.toThrow();
    expect(() => assertProductionLicensingBillingConfigured("local", stubBilling)).not.toThrow();
  });

  it("composes NO platform billing adapter without dedicated billing credentials — the store's Stripe key never doubles as Morbeh's", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        STRIPE_SECRET_KEY: "sk_test_store",
        STRIPE_WEBHOOK_SECRET: "whsec_store",
      }),
    );
    expect(core.paymentProvider).toBeInstanceOf(StripePaymentProvider);
    expect(core.platformBillingPayments).toBeUndefined();
  });

  it("composes the real platform billing adapter once dedicated billing credentials are configured", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        PLATFORM_BILLING_STRIPE_SECRET_KEY: "sk_test_billing",
        PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET: "whsec_billing",
      }),
    );
    expect(core.platformBillingPayments).toBeInstanceOf(PlatformBillingPaymentsAdapter);
    expect(core.platformBillingPayments?.backing).toBe("real");
  });

  it("refuses to compose billing on the store's webhook endpoint secret — billing events must not reach the store handler", () => {
    expect(() =>
      buildRuntimeCore(
        loadRuntimeConfig({
          ...validEnv,
          STRIPE_SECRET_KEY: "sk_test_store",
          STRIPE_WEBHOOK_SECRET: "whsec_same",
          PLATFORM_BILLING_STRIPE_SECRET_KEY: "sk_test_billing",
          PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET: "whsec_same",
        }),
      ),
    ).toThrow(/PLATFORM_BILLING_STRIPE_WEBHOOK_SECRET/);
  });

  it("a half-configured billing PSP composes nothing (the guard then names what is missing)", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PLATFORM_BILLING_STRIPE_SECRET_KEY: "sk_test_billing" }),
    );
    expect(core.platformBillingPayments).toBeUndefined();
  });

  it("FAILS CLOSED outside local while the resolved object-storage adapter is still the in-memory stub (M2-2)", () => {
    expect(() =>
      assertProductionObjectStorageConfigured("production", new InMemoryObjectStorage()),
    ).toThrow(/object-storage/);
    expect(() =>
      assertProductionObjectStorageConfigured("production", new InMemoryObjectStorage()),
    ).toThrow(/S3_ENDPOINT/);
  });

  it("stays permissive in local while still the in-memory stub (matches the other guards' dev-mode behavior)", () => {
    expect(() =>
      assertProductionObjectStorageConfigured("local", new InMemoryObjectStorage()),
    ).not.toThrow();
  });

  it("does NOT throw outside local once a real adapter is resolved — the guard is adapter-identity-based, not appEnv-only", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        S3_ENDPOINT: "http://localhost:9000",
        S3_ACCESS_KEY_ID: "minioadmin",
        S3_SECRET_ACCESS_KEY: "minioadmin",
      }),
    );
    expect(() =>
      assertProductionObjectStorageConfigured("production", core.objectStorage),
    ).not.toThrow();
  });

  it("D48: the in-memory email credential vault FAILS CLOSED outside local", () => {
    expect(() =>
      assertProductionEmailVaultConfigured("production", new InMemoryEmailConnectionVault()),
    ).toThrow(/EMAIL_CREDENTIALS_KEK_REF/);
    expect(() =>
      assertProductionEmailVaultConfigured("staging", new InMemoryEmailConnectionVault()),
    ).toThrow(/in-memory email credential vault/);
  });

  it("D48: the in-memory vault is permitted in local; a real vault, or none (503 NOT_CONFIGURED), is fine anywhere", () => {
    expect(() =>
      assertProductionEmailVaultConfigured("local", new InMemoryEmailConnectionVault()),
    ).not.toThrow();
    expect(() => assertProductionEmailVaultConfigured("production", undefined)).not.toThrow();
    expect(() =>
      assertProductionEmailVaultConfigured("production", buildEmailConnectionVault("k".repeat(32))),
    ).not.toThrow();
  });

  it("D45: buildRuntimeCore has no sign-up email adapter any more (customer mail is the store's own connection)", () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    expect("signupEmail" in core).toBe(false);
  });

  it("T14.5: dunning is enabled + no real notification delivery path ⇒ FAILS CLOSED outside local", () => {
    expect(() => assertProductionDunningNotificationsConfigured("production")).toThrow(
      /dunning is enabled/,
    );
  });

  it("T14.5: stays permissive in local (matches the other guards' dev-mode behavior)", () => {
    expect(() => assertProductionDunningNotificationsConfigured("local")).not.toThrow();
  });

  it("FAILS CLOSED outside local while any integration port is still an offline stub (Phase 3, C-03) — names every stubbed port in one error, matching the real production literal (api.ts's `integrationPorts`) which lists exactly these 2 after Tasks 9-13 wired real adapters over 8 of the original 12, Task 17a wired the 9th, orderCreation (C-2), and Plan 3C wired the last two checkout ports, taxCalculation and shippingCalculation", () => {
    const allStubbed = {
      shippingPort: undefined,
      financePort: undefined,
    };
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).toThrow(
      /shippingPort, financePort/,
    );
    // Plan 3C: taxCalculation / shippingCalculation are real adapters wireAdmin wires by default
    // (the shop's own tax settings and shipping zones), so — like orderCreation below — they are in
    // neither the literal nor the error text: re-listing them would re-stub ports that have a real adapter.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).not.toThrow(
      /taxCalculation|shippingCalculation/,
    );
    // shippingPort: the third genuinely-missing capability, found during Phase 3 implementation
    // (not one of the two the original plan named) — nothing computes package weight anywhere.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).toThrow(
      /shippingPort needs a source of package weight\/dimensions/,
    );
    // financePort: deliberately different in kind — a guard against a redundant write path, not a
    // missing capability. Assert the distinction is actually stated, not just the port name.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).toThrow(
      /financePort is different in kind/,
    );
    // This sentence has been wrong in multiple directions over time, so its CURRENT (correct)
    // state is pinned directly rather than by another round of "must not say X":
    //  - Before 1b9c639 it claimed Finance "already receives" these postings via
    //    PaymentsCapturedConsumer/RefundsIssuedConsumer — false, neither was registered.
    //  - Between Task 17b and that fix it claimed worker.ts "registers exactly one consumer" and
    //    "nothing for Finance" — false in the other direction, since Task 17b registered Finance's
    //    OrdersPaidConsumer over orders.order.paid (buildOrdersPaidConsumerRuntimes).
    //  - WP-11 (F-11) registered the remaining two (buildFinanceSettlementConsumerRuntimes), so
    //    the message now states all three are registered — the gap it used to describe is closed.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).toThrow(
      /OrdersPaidConsumer, PaymentsCapturedConsumer, and RefundsIssuedConsumer are ALL registered/,
    );
    // ...and must NOT still claim either consumer is unregistered.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).not.toThrow(
      /nothing instantiates them/,
    );
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).not.toThrow(
      /registers exactly one consumer/,
    );
    // orderCreation (Task 17b, C-2): Task 16 listed it here as a genuinely-missing capability;
    // Task 17a wired `OrderCreationAdapter` over Orders' own `CreateOrderFromCheckout` as
    // `wireAdmin`'s UNCONDITIONAL default, so re-listing it would re-stub a port that already has
    // a real adapter — exactly what happened to the other 8 in Phase 3. It must be gone from both
    // the literal and the error text.
    expect(() => assertProductionIntegrationPortsConfigured("production", allStubbed)).not.toThrow(
      /orderCreation/,
    );
  });

  it("stays permissive in local (matches the other guards' dev-mode behavior)", () => {
    expect(() =>
      assertProductionIntegrationPortsConfigured("local", { paymentPort: undefined }),
    ).not.toThrow();
  });

  it("FAILS CLOSED outside local naming only the ports still stubbed, once some are resolved", () => {
    const fakePaymentPort = { requestCapture: vi.fn() };
    expect(() =>
      assertProductionIntegrationPortsConfigured("production", {
        paymentPort: fakePaymentPort,
        inventoryPort: undefined,
      }),
    ).toThrow(/^api: inventoryPort is still offline/);
  });

  it("stays permissive outside local once every port is resolved", () => {
    const fakePort = { requestCapture: vi.fn() };
    expect(() =>
      assertProductionIntegrationPortsConfigured("production", {
        paymentPort: fakePort,
        inventoryPort: fakePort,
      }),
    ).not.toThrow();
  });
});

describe("PrismaPaymentVerificationAdapter (M2-7 — now also wired into the consumer path's MarkOrderPaid, not just the admin path)", () => {
  interface FakeRow {
    readonly id: string;
    readonly orderRef: string;
    readonly tenantId: string;
    readonly status: string;
  }

  function fakePrisma(rows: readonly FakeRow[]): Database {
    const client = {
      $executeRaw: async () => 0,
      paymentIntent: {
        findFirst: async ({ where }: { where: FakeRow }) => {
          const row = rows.find(
            (r) =>
              r.id === where.id &&
              r.orderRef === where.orderRef &&
              r.tenantId === where.tenantId &&
              r.status === where.status,
          );
          return row ?? null;
        },
      },
      // Deliberately partial fixture (`paymentIntent.findFirst` + the transaction hooks
      // `runReadScoped` needs) — needs the `unknown` hop since it has no structural overlap with
      // the full `Database` (PrismaClient) type.
    };
    return {
      ...client,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as unknown as Database;
  }

  it("accepts a captured payment matching both the order and the tenant", async () => {
    const prisma = fakePrisma([
      { id: "pay-1", orderRef: "order-1", tenantId: "tenant-local", status: "captured" },
    ]);
    const adapter = new PrismaPaymentVerificationAdapter(prisma);

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-local")).toBe(true);
  });

  it("one adapter instance serves two tenants: tenant B cannot verify tenant A's captured payment (ADR-0014)", async () => {
    const prisma = fakePrisma([
      { id: "pay-1", orderRef: "order-1", tenantId: "tenant-a", status: "captured" },
    ]);
    const adapter = new PrismaPaymentVerificationAdapter(prisma);

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-a")).toBe(true);
    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-b")).toBe(false);
  });

  it("rejects when no matching captured payment exists — the invalid case", async () => {
    const adapter = new PrismaPaymentVerificationAdapter(fakePrisma([]));

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-local")).toBe(false);
  });

  it("rejects a payment id captured for a different order (replayed/mismatched event guard)", async () => {
    const prisma = fakePrisma([
      { id: "pay-1", orderRef: "order-2", tenantId: "tenant-local", status: "captured" },
    ]);
    const adapter = new PrismaPaymentVerificationAdapter(prisma);

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-local")).toBe(false);
  });

  it("rejects a payment scoped to a different tenant (tenant-isolation guard)", async () => {
    const prisma = fakePrisma([
      { id: "pay-1", orderRef: "order-1", tenantId: "other-tenant", status: "captured" },
    ]);
    const adapter = new PrismaPaymentVerificationAdapter(prisma);

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-local")).toBe(false);
  });

  it("rejects a matching row that is not yet captured (e.g. still requires_payment)", async () => {
    const prisma = fakePrisma([
      { id: "pay-1", orderRef: "order-1", tenantId: "tenant-local", status: "requires_payment" },
    ]);
    const adapter = new PrismaPaymentVerificationAdapter(prisma);

    expect(await adapter.hasCapturedPayment("order-1", "pay-1", "tenant-local")).toBe(false);
  });
});

describe("PrismaRefundVerificationAdapter (Phase A.2 — F-04 closure: refundable ceiling derived from Payments' own charges/refunds ledger)", () => {
  interface FakeCharge {
    readonly amountMinor: number;
  }
  interface FakeRefund {
    readonly amountMinor: number;
    readonly status?: string;
  }
  interface FakeIntentRow {
    readonly orderRef: string;
    readonly tenantId: string;
    readonly currency: string;
    readonly charges: readonly FakeCharge[];
    readonly refunds: readonly FakeRefund[];
  }

  function fakePrisma(rows: readonly FakeIntentRow[]): Database {
    const client = {
      $executeRaw: async () => 0,
      paymentIntent: {
        findMany: async ({
          where,
        }: {
          where: { orderRef: string; tenantId: string; currency: string };
        }) =>
          rows.filter(
            (r) =>
              r.orderRef === where.orderRef &&
              r.tenantId === where.tenantId &&
              r.currency === where.currency,
          ),
      },
      // Deliberately partial fixture (only `paymentIntent.findMany`) — same convention as
      // `PrismaPaymentVerificationAdapter`'s fixture above.
    };
    return {
      ...client,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as unknown as Database;
  }

  const CAPTURED_1000_REFUNDED_200: FakeIntentRow = {
    orderRef: "order-1",
    tenantId: "tenant-local",
    currency: "USD",
    charges: [{ amountMinor: 1000 }],
    refunds: [{ amountMinor: 200 }],
  };

  it("one adapter instance serves two tenants: tenant B cannot borrow tenant A's refundable ceiling (ADR-0014)", async () => {
    const adapter = new PrismaRefundVerificationAdapter(
      fakePrisma([{ ...CAPTURED_1000_REFUNDED_200, tenantId: "tenant-a" }]),
    );

    expect(await adapter.isRefundable("order-1", 300, "USD", "tenant-a")).toBe(true);
    expect(await adapter.isRefundable("order-1", 300, "USD", "tenant-b")).toBe(false);
  });

  it("valid: a refund well within the remaining ceiling (300 of 800 remaining) is allowed", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([CAPTURED_1000_REFUNDED_200]));
    expect(await adapter.isRefundable("order-1", 300, "USD", "tenant-local")).toBe(true);
  });

  it("boundary: a refund of exactly the remaining ceiling (800) is allowed", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([CAPTURED_1000_REFUNDED_200]));
    expect(await adapter.isRefundable("order-1", 800, "USD", "tenant-local")).toBe(true);
  });

  it("invalid: a refund one cent over the remaining ceiling (801) is rejected", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([CAPTURED_1000_REFUNDED_200]));
    expect(await adapter.isRefundable("order-1", 801, "USD", "tenant-local")).toBe(false);
  });

  it("extreme (Task 4 exploit scenario): captured=1000, alreadyRefunded=200, requested=5000 is rejected — never reaches PaymentsPort", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([CAPTURED_1000_REFUNDED_200]));
    expect(await adapter.isRefundable("order-1", 5000, "USD", "tenant-local")).toBe(false);
  });

  it("extreme: an absurd request (1,000,000) against a 0-captured order is rejected", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([]));
    expect(await adapter.isRefundable("order-1", 1_000_000, "USD", "tenant-local")).toBe(false);
  });

  it("sums charges/refunds across multiple payment intents for the same order", async () => {
    const rows: FakeIntentRow[] = [
      {
        orderRef: "order-1",
        tenantId: "tenant-local",
        currency: "USD",
        charges: [{ amountMinor: 600 }],
        refunds: [],
      },
      {
        orderRef: "order-1",
        tenantId: "tenant-local",
        currency: "USD",
        charges: [{ amountMinor: 400 }],
        refunds: [{ amountMinor: 200 }],
      },
    ];
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma(rows));
    // totalCaptured = 1000, totalRefunded = 200, remaining = 800
    expect(await adapter.isRefundable("order-1", 800, "USD", "tenant-local")).toBe(true);
    expect(await adapter.isRefundable("order-1", 801, "USD", "tenant-local")).toBe(false);
  });

  it("rejects a refund scoped to a different tenant (tenant-isolation guard)", async () => {
    const adapter = new PrismaRefundVerificationAdapter(
      fakePrisma([{ ...CAPTURED_1000_REFUNDED_200, tenantId: "other-tenant" }]),
    );
    expect(await adapter.isRefundable("order-1", 300, "USD", "tenant-local")).toBe(false);
  });

  it("Phase A.10 (Task 3): a FAILED refund's released reservation does not shrink the refundable ceiling", async () => {
    const row: FakeIntentRow = {
      orderRef: "order-1",
      tenantId: "tenant-local",
      currency: "USD",
      charges: [{ amountMinor: 1000 }],
      // A prior refund attempt that failed at the PSP — its reservation was released
      // (`PaymentIntent.remaining()` already excludes it domain-side); this adapter's OWN ceiling
      // check must match, not double-count it as still-refunded.
      refunds: [{ amountMinor: 600, status: "failed" }],
    };
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([row]));
    // remaining = 1000 - 0 (failed excluded) = 1000, not 1000 - 600 = 400.
    expect(await adapter.isRefundable("order-1", 1000, "USD", "tenant-local")).toBe(true);
  });

  it("rejects a currency mismatch (order captured in USD, refund requested in EUR)", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([CAPTURED_1000_REFUNDED_200]));
    expect(await adapter.isRefundable("order-1", 300, "EUR", "tenant-local")).toBe(false);
  });

  it("rejects any amount when no captured payment exists for the order", async () => {
    const adapter = new PrismaRefundVerificationAdapter(fakePrisma([]));
    expect(await adapter.isRefundable("order-1", 1, "USD", "tenant-local")).toBe(false);
  });
});

describe("PrismaPaymentsPortAdapter (Phase A.3 — refund execution closure: bridges Returns' PaymentsPort to Payments' real RefundPaymentLifecycle)", () => {
  interface FakeCharge {
    readonly amountMinor: number;
  }
  interface FakeRefund {
    readonly amountMinor: number;
    readonly status?: string;
  }
  interface FakeIntentRow {
    readonly id: string;
    readonly orderRef: string;
    readonly tenantId: string;
    readonly currency: string;
    readonly charges: readonly FakeCharge[];
    readonly refunds: readonly FakeRefund[];
  }

  function fakePrisma(rows: readonly FakeIntentRow[]): Database {
    const client = {
      $executeRaw: async () => 0,
      paymentIntent: {
        findMany: async ({
          where,
        }: {
          where: { orderRef: string; tenantId: string; currency: string };
        }) =>
          rows.filter(
            (r) =>
              r.orderRef === where.orderRef &&
              r.tenantId === where.tenantId &&
              r.currency === where.currency,
          ),
      },
      // Deliberately partial fixture (only `paymentIntent.findMany`) — same convention as
      // `PrismaRefundVerificationAdapter`'s fixture above; the WRITE goes through the fake
      // `PaymentController` below, never through this fake client.
    };
    return {
      ...client,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as unknown as Database;
  }

  /** Records every call and returns a fixed `ControllerResponse` — proves exactly what the
   * adapter sent downstream, without needing a real Payments composition. */
  function fakePaymentController(
    response: { status: number; body: unknown } = { status: 200, body: { status: "refunded" } },
  ): { controller: PaymentController; calls: unknown[] } {
    const calls: unknown[] = [];
    const controller = {
      refundLifecycle: async (input: unknown) => {
        calls.push(input);
        return response;
      },
    } as unknown as PaymentController;
    return { controller, calls };
  }

  const SINGLE_INTENT_800_REMAINING: FakeIntentRow = {
    id: "intent-1",
    orderRef: "order-1",
    tenantId: "tenant-local",
    currency: "USD",
    charges: [{ amountMinor: 1000 }],
    refunds: [{ amountMinor: 200 }],
  };

  it("selects the matching intent and delegates to payments.refundLifecycle with paymentIntentId/amountMinor/currency/idempotencyKey", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    await adapter.requestRefund("order-1", 300, "USD", "return-1:refund", "tenant-local");

    expect(calls).toEqual([
      {
        tenantId: "tenant-local",
        paymentIntentId: "intent-1",
        amountMinor: 300,
        currency: "USD",
        idempotencyKey: "return-1:refund",
      },
    ]);
  });

  it("threads Returns' caller-supplied idempotency key through unchanged (Phase A.5 — previously discarded)", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    await adapter.requestRefund("order-1", 300, "USD", "return-42:refund", "tenant-local");
    await adapter.requestRefund("order-1", 300, "USD", "return-42:refund", "tenant-local");

    expect(calls).toHaveLength(2);
    expect((calls[0] as { idempotencyKey: string }).idempotencyKey).toBe("return-42:refund");
    expect((calls[1] as { idempotencyKey: string }).idempotencyKey).toBe("return-42:refund");
  });

  it("boundary: refunding exactly the remaining ceiling (800) succeeds", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    await adapter.requestRefund("order-1", 800, "USD", "return-1:refund", "tenant-local");

    expect(calls).toHaveLength(1);
  });

  it("says the refund is not possible, and calls nothing, when no intent has sufficient remaining amount", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    expect(
      await adapter.requestRefund("order-1", 801, "USD", "return-1:refund", "tenant-local"),
    ).toEqual({ state: "not_possible" });
    expect(calls).toHaveLength(0);
  });

  it("says the refund is not possible when no payment intent exists for the order at all", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(fakePrisma([]), controller);

    expect(
      await adapter.requestRefund("order-1", 1, "USD", "return-1:refund", "tenant-local"),
    ).toEqual({ state: "not_possible" });
    expect(calls).toHaveLength(0);
  });

  it("scopes to tenant — an intent under a different tenant is never selected", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([{ ...SINGLE_INTENT_800_REMAINING, tenantId: "other-tenant" }]),
      controller,
    );

    expect(
      await adapter.requestRefund("order-1", 300, "USD", "return-1:refund", "tenant-local"),
    ).toEqual({ state: "not_possible" });
    expect(calls).toHaveLength(0);
  });

  it("scopes to currency — an intent captured in a different currency is never selected", async () => {
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    expect(
      await adapter.requestRefund("order-1", 300, "EUR", "return-1:refund", "tenant-local"),
    ).toEqual({ state: "not_possible" });
    expect(calls).toHaveLength(0);
  });

  it("selects among multiple intents for the same order, picking the one with sufficient remaining", async () => {
    const rows: FakeIntentRow[] = [
      {
        id: "intent-1",
        orderRef: "order-1",
        tenantId: "tenant-local",
        currency: "USD",
        charges: [{ amountMinor: 200 }],
        refunds: [],
      },
      {
        id: "intent-2",
        orderRef: "order-1",
        tenantId: "tenant-local",
        currency: "USD",
        charges: [{ amountMinor: 1000 }],
        refunds: [],
      },
    ];
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(fakePrisma(rows), controller);

    await adapter.requestRefund("order-1", 900, "USD", "return-1:refund", "tenant-local");

    expect(calls).toEqual([
      {
        tenantId: "tenant-local",
        paymentIntentId: "intent-2",
        amountMinor: 900,
        currency: "USD",
        idempotencyKey: "return-1:refund",
      },
    ]);
  });

  it("Phase A.10 (Task 3): a FAILED refund on the target intent does not shrink the remaining amount this adapter computes", async () => {
    const row: FakeIntentRow = {
      id: "intent-1",
      orderRef: "order-1",
      tenantId: "tenant-local",
      currency: "USD",
      charges: [{ amountMinor: 1000 }],
      refunds: [{ amountMinor: 700, status: "failed" }],
    };
    const { controller, calls } = fakePaymentController();
    const adapter = new PrismaPaymentsPortAdapter(fakePrisma([row]), controller);

    // Pre-fix this adapter computed remaining = 1000 - 700 = 300 and would have rejected this call
    // ("no payment intent has sufficient remaining amount") even though the failed refund's
    // reservation was actually released — the domain's own `remaining()` would allow the full 1000.
    await adapter.requestRefund(
      "order-1",
      1000,
      "USD",
      "return-failed-retry:refund",
      "tenant-local",
    );

    expect(calls).toEqual([
      {
        tenantId: "tenant-local",
        paymentIntentId: "intent-1",
        amountMinor: 1000,
        currency: "USD",
        idempotencyKey: "return-failed-retry:refund",
      },
    ]);
  });

  it("propagates a downstream failure (Payments rejects the refund, e.g. 409 over-capture) as a thrown error — never a silent success", async () => {
    const { controller, calls } = fakePaymentController({
      status: 409,
      body: { code: "BUSINESS_RULE", message: "refund exceeds captured amount" },
    });
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    await expect(
      adapter.requestRefund("order-1", 300, "USD", "return-1:refund", "tenant-local"),
    ).rejects.toThrow(/refund execution failed \(status 409\)/);
    expect(calls).toHaveLength(1); // it DID call through — the failure is Payments', not a silent no-op
  });

  it("a 202 (not confirmed) is never read as success", async () => {
    const { controller, calls } = fakePaymentController({
      status: 202,
      body: { state: "unconfirmed", refundId: "refund-1" },
    });
    const adapter = new PrismaPaymentsPortAdapter(
      fakePrisma([SINGLE_INTENT_800_REMAINING]),
      controller,
    );

    expect(
      await adapter.requestRefund("order-1", 300, "USD", "return-1:refund", "tenant-local"),
    ).toEqual({ state: "unconfirmed", refundId: "refund-1" });
    expect(calls).toHaveLength(1);
  });
});

describe("refund capacity in the Returns adapters (N5: one rule, refundHoldsCapacity)", () => {
  const NOW = new Date("2026-12-23T08:00:00.000Z");
  const clock = { now: () => NOW };
  const ago = (ms: number) => new Date(NOW.getTime() - ms);

  function prismaHolding(refund: {
    status: string;
    occurredAt: Date;
    sentAt: Date | null;
  }): Database {
    const client = {
      $executeRaw: async () => 0,
      paymentIntent: {
        findMany: async () => [
          {
            id: "intent-1",
            charges: [{ amountMinor: 1000 }],
            refunds: [{ amountMinor: 700, ...refund }],
          },
        ],
      },
    };
    return {
      ...client,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(client),
    } as unknown as Database;
  }

  const cases = [
    ["a never-sent reservation 60 s old no longer holds money", "pending", 60_000, null, true],
    ["a never-sent reservation 59 s old still holds it", "pending", 59_000, null, false],
    [
      "a sent, unconfirmed refund holds it however old",
      "pending",
      3_600_000,
      ago(3_600_000),
      false,
    ],
    ["a completed refund holds it", "completed", 3_600_000, null, false],
    ["a failed refund does not", "failed", 0, null, true],
  ] as const;

  it.each(cases)("verification: %s", async (_name, status, age, sentAt, free) => {
    const prisma = prismaHolding({ status, occurredAt: ago(age), sentAt });
    const adapter = new PrismaRefundVerificationAdapter(prisma, clock);
    expect(await adapter.isRefundable("order-1", 1000, "USD", "tenant-local")).toBe(free);
  });

  it.each(cases)("execution: %s", async (_name, status, age, sentAt, free) => {
    const prisma = prismaHolding({ status, occurredAt: ago(age), sentAt });
    const controller = {
      refundLifecycle: async () => ({ status: 200, body: {} }),
    } as unknown as PaymentController;
    const adapter = new PrismaPaymentsPortAdapter(prisma, controller, clock);
    const call = adapter.requestRefund("order-1", 1000, "USD", "return-1:refund", "tenant-local");
    const unconfirmed = status === "pending" && sentAt !== null;
    expect(await call).toEqual({
      state: free ? "completed" : unconfirmed ? "blocked" : "not_possible",
    });
  });
});

describe("scheduler jobs", () => {
  it("defines the outbox-prune job and the loop respects the distributed lock", async () => {
    const core = buildRuntimeCore(loadRuntimeConfig(validEnv));
    const jobs = buildJobs(core);
    expect(jobs.map((j) => j.name)).toEqual([
      "outbox-prune",
      "cdc-watchdog",
      "billing-renewals",
      "billing-dunning-retries",
    ]);

    let ran = 0;
    const silent: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      child: () => silent,
    };
    const timers = startJobLoop(
      [{ name: "t", intervalMs: 5, run: async () => void (ran += 1) }],
      silent,
      { acquire: async () => null }, // another instance holds the lock
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    for (const t of timers) clearInterval(t);
    expect(ran).toBe(0); // lock respected — single-flight across instances
  });
});

describe("O15 rotation composition (…_KEK_REF_PREVIOUS)", () => {
  const current = "kek-test-bbbb".padEnd(40, "b");
  const previous = "kek-test-aaaa".padEnd(40, "a");
  const carriers = { ADMIN_API_PUBLIC_URL: "https://api.example.com/" };

  it("no PREVIOUS ⇒ no re-seal plan, whatever else is configured", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        PAYMENT_CREDENTIALS_KEK_REF: current,
        SHIPPING_CREDENTIALS_KEK_REF: current.replace(/b/g, "c"),
        ...carriers,
      }),
    );
    expect(core.credentialReseal).toBeUndefined();
  });

  it("PAYMENT PREVIOUS ⇒ payments AND billing card tokens are re-sealed; shipping is not", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        PAYMENT_CREDENTIALS_KEK_REF: current,
        PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS: previous,
      }),
    );
    expect(core.credentialReseal?.targets.map((target) => target.name)).toEqual([
      "payments",
      "billing",
    ]);
  });

  it("SHIPPING PREVIOUS ⇒ only shipping is re-sealed", () => {
    const core = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        SHIPPING_CREDENTIALS_KEK_REF: current,
        SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS: previous,
        ...carriers,
      }),
    );
    expect(core.credentialReseal?.targets.map((target) => target.name)).toEqual(["shipping"]);
  });

  it("the payments vault seals under the CURRENT ref and still opens a row sealed under the previous one", async () => {
    const before = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PAYMENT_CREDENTIALS_KEK_REF: previous }),
    ).paymentCredentialVault;
    const old = await before?.seal("t-1", "paymob", { secretKey: "sk-test-1111" });
    expect(old).toBeDefined();

    const rotated = buildRuntimeCore(
      loadRuntimeConfig({
        ...validEnv,
        PAYMENT_CREDENTIALS_KEK_REF: current,
        PAYMENT_CREDENTIALS_KEK_REF_PREVIOUS: previous,
      }),
    ).paymentCredentialVault;
    expect(await rotated?.open("t-1", "paymob", old ?? "")).toEqual({ secretKey: "sk-test-1111" });

    const fresh = await rotated?.seal("t-1", "paymob", { secretKey: "sk-test-1111" });
    const currentOnly = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PAYMENT_CREDENTIALS_KEK_REF: current }),
    ).paymentCredentialVault;
    expect(await currentOnly?.open("t-1", "paymob", fresh ?? "")).toEqual({
      secretKey: "sk-test-1111",
    });
    expect(fresh).not.toContain("kekRef");
    expect(fresh).not.toContain(current);
    expect(fresh).not.toContain(previous);
    // The previous key alone no longer opens new rows: they really are under the current one.
    const previousOnly = buildRuntimeCore(
      loadRuntimeConfig({ ...validEnv, PAYMENT_CREDENTIALS_KEK_REF: previous }),
    ).paymentCredentialVault;
    await expect(previousOnly?.open("t-1", "paymob", fresh ?? "")).rejects.toThrow(
      /could not be opened/,
    );
  });

  it("the carrier vault does the same under its own alias", async () => {
    const env = { ...validEnv, ...carriers };
    const old = await buildRuntimeCore(
      loadRuntimeConfig({ ...env, SHIPPING_CREDENTIALS_KEK_REF: previous }),
    ).carrierCredentialVault?.seal("t-1", "bosta", { apiKey: "bosta-key-1" });
    const rotated = buildRuntimeCore(
      loadRuntimeConfig({
        ...env,
        SHIPPING_CREDENTIALS_KEK_REF: current,
        SHIPPING_CREDENTIALS_KEK_REF_PREVIOUS: previous,
      }),
    ).carrierCredentialVault;
    expect(await rotated?.open("t-1", "bosta", old ?? "")).toEqual({ apiKey: "bosta-key-1" });
  });
});
