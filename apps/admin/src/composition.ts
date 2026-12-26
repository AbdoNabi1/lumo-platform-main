import { wireAnalytics } from "@platform/analytics";
import type { NativeTokenIssuer } from "@platform/auth";
import { wireAutomation } from "@platform/automation";
import { wireCart, type CartController } from "@platform/cart";
import {
  wireCatalog,
  type CategoryController,
  type CollectionController,
  type ProductController,
} from "@platform/catalog";
import {
  wireCheckout,
  type CheckoutController,
  type CheckoutSession,
  type CartConsumptionPort,
  type CartSnapshotPort,
  type InventoryValidationPort,
  type ExistingOrderLookupPort,
  type OrderCancellationPort as CheckoutOrderCancellationPort,
  type OrderStockReservationPort as CheckoutStockReservationPort,
  type OrderCreationPort,
  type OrderPlacedPort,
  type ShopperMarketingConsentPort,
  type PaymentInitiationPort,
  type PaymentMethodPort,
  type PricingValidationPort,
  type DiscountUsagePort,
  type DraftOrderCompletionPort,
  type PromotionValidationPort,
  type ShippingCalculationPort,
  type TaxCalculationPort,
} from "@platform/checkout";
import { wireComponents } from "@platform/components";
import { wireContent } from "@platform/content";
import type {
  AccessControl,
  AuditTrail,
  Clock,
  IdGenerator,
  PaymentProvider,
} from "@platform/contracts";
import { wireCoupons } from "@platform/coupons";
import { wireCustomer360 } from "@platform/customer-360";
import {
  lockOrderForStock,
  setTenantScope,
  type Database,
  type TransactionClient,
} from "@platform/db";
import type { EventSerializer } from "@platform/domain-events";
import { wireExperience } from "@platform/experience";
import { wireExperimentation } from "@platform/experimentation";
import { wireFeatureFlags } from "@platform/feature-flags-service";
import { wireFeatureRegistry } from "@platform/feature-registry";
import { wireFinance } from "@platform/finance";
import type { PostingAccounts } from "@platform/finance";
import {
  type FulfillmentController,
  type FulfillmentNotificationPort,
  type OrderLinesPort,
  wireFulfillment,
} from "@platform/fulfillment";
import { wireIdentity, type CustomerController } from "@platform/identity";
import { wireInventory, type InventoryController } from "@platform/inventory";
import {
  wireAdPlatforms,
  type CredentialPolicy,
  type CredentialVaultPort,
  type DeliverySyncPort,
} from "@platform/ad-platforms";
import {
  wireLeads,
  type LeadsController,
  type LeadTrackingPort,
  type ShopFactsPort,
} from "@platform/leads";
import {
  wireLicensing,
  type FinanceLedgerPort,
  type LicensingController,
  type PaymentsPort,
  type StoredMethodBillingDeps,
  type WiredLicensing,
} from "@platform/licensing";
import { wireLocalization } from "@platform/localization";
import { wireLoyalty, type LoyaltyController } from "@platform/loyalty";
import {
  wireMediaLibrary,
  type LegacyStorageKeys,
  type ObjectStoragePort,
  type ResolveMediaImages,
} from "@platform/media";
import {
  wireNotifications,
  type EmailConnectionVault,
  type StoreEmailProvider,
} from "@platform/notifications";
import {
  isOpenOrder,
  wireOrders,
  type InventoryPort as OrdersInventoryPort,
  type NotificationPort as OrdersNotificationPort,
  type OrderController,
  type PaymentPort as OrdersPaymentPort,
  type FulfillmentCancelPort as OrdersFulfillmentCancelPort,
  type PaymentVoidPort as OrdersPaymentVoidPort,
  type StockReleasePort as OrdersStockReleasePort,
  type PaymentVerificationPort,
  type ShippingPort as OrdersShippingPort,
  InMemoryStaffDirectory,
  type StaffDirectoryPort,
} from "@platform/orders";
import { wirePages } from "@platform/pages";
import {
  wirePayments,
  type FinancePort as PaymentsFinancePort,
  type NotificationPort as PaymentsNotificationPort,
  type OrdersPort as PaymentsOrdersPort,
  type PaymentController,
  type PaymentCredentialVault,
  type PaymentProviderResolver,
  type ProviderRegistration,
} from "@platform/payments";
import { wirePricing, type PriceController } from "@platform/pricing";
import { wirePromotions } from "@platform/promotions";
import { wireRecommendations } from "@platform/recommendations";
import { wireReporting } from "@platform/reporting";
import {
  wireReturns,
  type PaymentsPort as ReturnsPaymentsPort,
  type RefundVerificationPort,
  type ReturnStockPort,
} from "@platform/returns";
import { wireReviews, type ReviewsController } from "@platform/reviews";
import { wireSearch } from "@platform/search";
import {
  wireSecurity,
  HashedPasswordAuthProvider,
  type AuthenticationProviderPort,
  type MfaProviderResolver,
  type PasswordRegistrar,
  type PasswordResetTokenStore,
  type SecurityController,
  type WiredSecurity,
} from "@platform/security";
import { wireSeo } from "@platform/seo";
import {
  wireOnlineStore,
  type OnlineStoreController,
  type OnlineStorePublicReads,
  type StorefrontPasswordHasher,
} from "@platform/online-store";
import { wireShipping, type ShippingController, type ShippingWiringDeps } from "@platform/shipping";
import type { DistributedLock } from "@platform/contracts";
import {
  wireTenancy,
  type DnsVerifier,
  type PlatformMerchantRow,
  type ShopDomainView,
  type SiteType,
  type TenancyController,
  type TenantAvailability,
} from "@platform/tenancy";
import { ConflictError, logger as adminLogger, type Logger } from "@platform/utils";
import type { ShopDomainLike } from "./http/shop-link-url";
import { TenantProvisioner } from "./tenant-provisioning";
import { MerchantOnboarding } from "./merchant-onboarding/merchant-onboarding";
import { wireTheme } from "@platform/theme";
import type { LeadEmissionLedgerPort } from "@platform/tracking";
import { wireWishlist, type WishlistController } from "@platform/wishlist";
import { AllowAllAccessControl } from "./infrastructure/allow-all-access-control";
import {
  CheckoutShippingQuoteAdapter,
  CheckoutTaxCalculationAdapter,
} from "./infrastructure/cross-context/checkout-shipping-tax.adapters";
import {
  PrismaCustomerSegmentQuery,
  UnavailableCustomerSegmentQuery,
  type CustomerSegmentQuery,
} from "./infrastructure/cross-context/customer-segment-query";
import {
  PrismaPlatformMerchantFactsQuery,
  UnavailablePlatformMerchantFacts,
} from "./infrastructure/cross-context/platform-merchant-facts-query";
import { CartConsumptionAdapter } from "./infrastructure/cross-context/cart-consumption.adapter";
import { InventoryValidationAdapter } from "./infrastructure/cross-context/inventory-validation.adapter";
import {
  mediaImageRefs,
  scryptStorefrontPasswordHasher,
  tenancyShopHost,
  tenancyStoreIdentity,
} from "./infrastructure/cross-context/online-store.adapters";
import { onlineStoreLinkTargets } from "./infrastructure/cross-context/online-store-link-targets.adapter";
import { tenancyShopFacts } from "./infrastructure/cross-context/leads-shop-facts.adapter";
import { OrdersInventoryAdapter } from "./infrastructure/cross-context/orders-inventory.adapter";
import { CheckoutExistingOrderAdapter } from "./infrastructure/cross-context/checkout-existing-order.adapter";
import { OrderCreationAdapter } from "./infrastructure/cross-context/order-creation.adapter";
import { ShopperMarketingConsentAdapter } from "./infrastructure/cross-context/shopper-marketing-consent.adapter";
import { StoreSignupEmailAdapter } from "./infrastructure/store-signup-email-adapter";
import { StoreProfileAdapter } from "./infrastructure/cross-context/store-profile.adapter";
import { CustomerRecipientResolver } from "./infrastructure/cross-context/customer-recipient.adapter";
import { DraftInvoiceNotificationAdapter } from "./infrastructure/cross-context/draft-invoice-notification.adapter";
import { FulfillmentNotificationAdapter } from "./infrastructure/cross-context/fulfillment-notification.adapter";
import {
  OrdersTxLinesAdapter,
  RefundSettlingOrderLines,
} from "./infrastructure/cross-context/fulfillment-order-lines.adapter";
import { labelGateOf } from "./infrastructure/cross-context/label-gate";
import { OrderCancellations } from "./infrastructure/cross-context/order-cancellation";
import { OrderEdits } from "./infrastructure/cross-context/order-edit";
import { OrderEditAdminController } from "./interfaces/order-edit.admin-controller";
import { merchandiseUnresolvedResponse, resolveMerchandise } from "./http/merchandise-resolution";
import { OrderRefundRequests } from "./infrastructure/cross-context/order-refund-requests";
import { OrderRefundRestock } from "./infrastructure/cross-context/order-refund-restock";
import { OrderRefundSettlement } from "./infrastructure/cross-context/order-refund-settlement";
import { OrderCancelAdminController } from "./interfaces/order-cancel.admin-controller";
import { OrderRefundPageAdminController } from "./interfaces/order-refund-page.admin-controller";
import { UnannouncedOrders } from "./infrastructure/cross-context/notification-trigger";
import { OrderPlacedNotificationAdapter } from "./infrastructure/cross-context/order-placed-notification.adapter";
import { OrdersNotificationAdapter } from "./infrastructure/cross-context/orders-notification.adapter";
import { OrderEditedNotificationAdapter } from "./infrastructure/cross-context/order-edited-notification.adapter";
import { PrismaStaffDirectoryAdapter } from "./infrastructure/cross-context/staff-directory.adapter";
import { CatalogStockTargetValidator } from "./infrastructure/cross-context/stock-target-validator.adapter";
import { CatalogStockVariantSource } from "./infrastructure/cross-context/catalog-stock-variant-source.adapter";
import {
  NoActorLabels,
  PrismaActorLabelReader,
} from "./infrastructure/cross-context/actor-label-reader.adapter";
import { CatalogStockProductVariantsReader } from "./infrastructure/cross-context/stock-product-variants-reader.adapter";
import {
  NoOrderNumbers,
  PrismaOrderNumberReader,
} from "./infrastructure/cross-context/order-number-reader.adapter";
import type { ActorLabelReader } from "./interfaces/actor-label-reader";
import type { OrderNumberReader } from "./interfaces/order-number-reader";
import type { StockProductVariantsReader } from "./interfaces/stock-product-variants-reader";
import { OrdersPaymentAdapter } from "./infrastructure/cross-context/orders-payment.adapter";
import { OrdersFulfillmentCancelAdapter } from "./infrastructure/cross-context/orders-fulfillment-cancel.adapter";
import { OrdersPaymentVoidAdapter } from "./infrastructure/cross-context/orders-payment-void.adapter";
import {
  createStockCleanupRunner,
  OrderStockCleanup,
  type LockedOrderState,
  type StockCleanupRunner,
} from "./infrastructure/cross-context/order-stock-cleanup";
import {
  LedgerOnlySettlementReader,
  OrderShipmentSettlement,
  PrismaOrderShipmentSettlementReader,
} from "./infrastructure/cross-context/order-shipment-settlement";
import { ReturnAcceptPreviewProducer } from "./infrastructure/cross-context/return-accept-preview";
import { createInMemoryManualOverlapReader } from "./infrastructure/cross-context/return-manual-overlap";
import { ReturnRestockCoordinator } from "./infrastructure/cross-context/return-restock-coordinator";
import {
  InMemoryWarehouseNameReader,
  PrismaWarehouseNameReader,
  type WarehouseNameReader,
} from "./infrastructure/cross-context/warehouse-names";
import { OrdersStockReleaseAdapter } from "./infrastructure/cross-context/orders-stock-release.adapter";
import {
  CheckoutOrderCancellationAdapter,
  CheckoutStockReservationAdapter,
} from "./infrastructure/cross-context/checkout-stock-reservation.adapters";
import { CatalogPricingValidationAdapter } from "./infrastructure/cross-context/catalog-pricing-validation.adapter";
import {
  CheckoutPaymentInitiationAdapter,
  CheckoutPaymentMethodsAdapter,
} from "./infrastructure/cross-context/checkout-payment.adapters";
import { PaymentsNotificationAdapter } from "./infrastructure/cross-context/payments-notification.adapter";
import { StoreCurrencyRelabelAdapter } from "./infrastructure/cross-context/store-currency-relabel.adapter";
import { PaymentsOrdersAdapter } from "./infrastructure/cross-context/payments-orders.adapter";
import { DiscountUsageAdapter } from "./infrastructure/cross-context/discount-usage.adapter";
import { DraftOrderCompletionAdapter } from "./infrastructure/cross-context/draft-order-completion.adapter";
import { PromotionValidationAdapter } from "./infrastructure/cross-context/promotion-validation.adapter";
import { InMemoryAuditTrail } from "./infrastructure/in-memory-audit-trail";
import { LoggingSignupEmailAdapter } from "./infrastructure/logging-signup-email-adapter";
import type { AdminResponse } from "./interfaces/admin-response";
import { AccessAdminController } from "./interfaces/access.admin-controller";
import { AdminGuard } from "./interfaces/admin-guard";
import {
  LiveStaffAccessControl,
  securityStaffAccessReader,
} from "./interfaces/live-staff-access-control";
import { StaffAdminController } from "./interfaces/staff.admin-controller";
import { CustomerAuthAdminController } from "./interfaces/customer-auth.admin-controller";
import type { CustomerCredentialsPort } from "./interfaces/customer-credentials.port";
import { CustomerGuard } from "./interfaces/customer-guard";
import {
  StaffAuthAdminController,
  staffIdentifier,
} from "./interfaces/staff-auth.admin-controller";
import type { EmailSender } from "./interfaces/email-sender.port";
import { NotificationSettingsAdminController } from "./interfaces/notification-settings.admin-controller";
import { EmailConnectionAdminController } from "./interfaces/email-connection.admin-controller";
import type { SignupEmailPort } from "./interfaces/signup-email.port";
import { AnalyticsAdminController } from "./interfaces/analytics.admin-controller";
import { AutomationAdminController } from "./interfaces/automation.admin-controller";
import { CartAdminController } from "./interfaces/cart.admin-controller";
import { CheckoutAdminController } from "./interfaces/checkout.admin-controller";
import { ComponentsAdminController } from "./interfaces/components.admin-controller";
import { ContentAdminController } from "./interfaces/content.admin-controller";
import { CouponsAdminController } from "./interfaces/coupons.admin-controller";
import { Customer360AdminController } from "./interfaces/customer-360.admin-controller";
import { CustomersAdminController } from "./interfaces/customers.admin-controller";
import { CustomerSegmentsAdminController } from "./interfaces/customer-segments.admin-controller";
import { ExperienceAdminController } from "./interfaces/experience.admin-controller";
import { ExperimentationAdminController } from "./interfaces/experimentation.admin-controller";
import { FeatureFlagsAdminController } from "./interfaces/feature-flags.admin-controller";
import { FeatureRegistryAdminController } from "./interfaces/feature-registry.admin-controller";
import { FinanceAdminController } from "./interfaces/finance.admin-controller";
import { TaxSettingsAdminController } from "./interfaces/tax-settings.admin-controller";
import { FulfillmentAdminController } from "./interfaces/fulfillment.admin-controller";
import { InventoryAdminController } from "./interfaces/inventory.admin-controller";
import type { StockTargetValidator } from "./interfaces/stock-target-validator";
import { LicensingAdminController } from "./interfaces/licensing.admin-controller";
import { LocalizationAdminController } from "./interfaces/localization.admin-controller";
import { LoyaltyAdminController } from "./interfaces/loyalty.admin-controller";
import { MediaLibraryAdminController } from "./interfaces/media-library.admin-controller";
import { NotificationsAdminController } from "./interfaces/notifications.admin-controller";
import { OrdersAdminController } from "./interfaces/orders.admin-controller";
import { OnlineStoreAdminController } from "./interfaces/online-store.admin-controller";
import { DraftOrdersAdminController } from "./interfaces/draft-orders.admin-controller";
import { PagesAdminController } from "./interfaces/pages.admin-controller";
import { PaymentsAdminController } from "./interfaces/payments.admin-controller";
import { PricingAdminController } from "./interfaces/pricing.admin-controller";
import { ProductsAdminController } from "./interfaces/products.admin-controller";
import { CollectionsAdminController } from "./interfaces/collections.admin-controller";
import { PromotionsAdminController } from "./interfaces/promotions.admin-controller";
import { DiscountsAdminController } from "./interfaces/discounts/discounts.admin-controller";
import { RecommendationsAdminController } from "./interfaces/recommendations.admin-controller";
import { ReportingAdminController } from "./interfaces/reporting.admin-controller";
import {
  CanonicalOnlyAliasReader,
  PrismaOrderRefAliasReader,
  ReturnOrderFactsAdapter,
} from "./infrastructure/cross-context/returns-order-facts.adapter";
import { ReturnsAdminController } from "./interfaces/returns.admin-controller";
import { ReviewsAdminController } from "./interfaces/reviews.admin-controller";
import { SearchAdminController } from "./interfaces/search.admin-controller";
import { SecurityAiGovernanceAdminController } from "./interfaces/security-ai-governance.admin-controller";
import { SecurityAuthorizationAdminController } from "./interfaces/security-authorization.admin-controller";
import { SecurityIdentityAdminController } from "./interfaces/security-identity.admin-controller";
import { SecurityOperationsAdminController } from "./interfaces/security-operations.admin-controller";
import { SecuritySecretsAdminController } from "./interfaces/security-secrets.admin-controller";
import { SecuritySessionsAdminController } from "./interfaces/security-sessions.admin-controller";
import { SeoAdminController } from "./interfaces/seo.admin-controller";
import { ShippingAdminController } from "./interfaces/shipping.admin-controller";
import { ShippingZonesAdminController } from "./interfaces/shipping-zones.admin-controller";
import { CarrierSettingsAdminController } from "./interfaces/carrier-settings.admin-controller";
import { CarrierShippingAdminController } from "./interfaces/carrier-shipping.admin-controller";
import { CarrierOrderAdapter } from "./carrier-shipping/carrier-order.adapter";
import { CarrierFulfillmentAdapter } from "./carrier-shipping/carrier-fulfillment.adapter";
import { OrderFulfilmentHistory } from "./carrier-shipping/order-fulfilment-history";
import { ShipOrderWithCarrier } from "./carrier-shipping/ship-order-with-carrier";
// type-only WiredAdmin import inside; no runtime cycle (preflight F23)
import { resolveLineImages } from "./http/product-images";
import type { PlatformMerchant360Ports } from "./application/platform/merchant-360";
import type { PlatformMerchantFactsPort } from "./application/platform/merchant-facts";
import { PlatformMerchant360AdminController } from "./interfaces/platform-merchant-360.admin-controller";
import { TenancyAdminController } from "./interfaces/tenancy.admin-controller";
import { ThemeAdminController } from "./interfaces/theme.admin-controller";
import { AdPlatformsAdminController } from "./interfaces/ad-platforms.admin-controller";
import { LeadsAdminController } from "./interfaces/leads.admin-controller";
import { WishlistAdminController } from "./interfaces/wishlist.admin-controller";

/**
 * Chart-of-accounts references Finance's `LedgerPoster` posts commerce events to (Sprint 3.1).
 * Not named by any primary source at file-level — a documented composition-time default, held
 * here rather than invented inside the Finance package itself.
 */
const DEFAULT_FINANCE_POSTING_ACCOUNTS: PostingAccounts = {
  revenue: "4000-REVENUE",
  receivable: "1200-ACCOUNTS-RECEIVABLE",
  cogs: "5000-COGS",
  inventory: "1300-INVENTORY",
  refundContra: "4900-REFUNDS",
  expense: "6000-EXPENSES",
  cash: "1000-CASH",
  fees: "6100-FEES",
};

/** The DNS records custom domains must point at, as configured for the runtime's DNS verifier. */
export interface StorefrontDnsTargetInput {
  /** The name a subdomain CNAMEs to; absent ⇒ no CNAME target configured. */
  readonly cname?: string;
  /** The storefront's public IPv4s, for apex domains (A records). */
  readonly ipv4: readonly string[];
}

/** `GET /store/domains`'s `dnsTarget`: always present, `null`/empty when not configured. */
export interface StorefrontDnsTarget {
  readonly cname: string | null;
  readonly ipv4: readonly string[];
}

export interface AdminWiringDeps {
  readonly carrierRegistrations?: ShippingWiringDeps["carrierRegistrations"];
  readonly carrierCredentialVault?: ShippingWiringDeps["carrierCredentialVault"];
  readonly randomSecret?: ShippingWiringDeps["randomSecret"];
  readonly distributedLock?: DistributedLock;
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * RBAC decision point for every admin action (ADR-0007). Defaults to the permissive
   * `AllowAllAccessControl` until the real provider (Ory/Keto, Phase 2) is wired — swapping it is
   * a composition change only; controller signatures stay frozen.
   */
  readonly accessControl?: AccessControl;
  /**
   * Immutable audit sink for every authorization decision (ADR-0009). Defaults to the in-memory
   * trail; the production adapter appends `audit.entry.recorded` through the outbox.
   */
  readonly auditTrail?: AuditTrail;
  /**
   * Production persistence (G-39). Present ⇒ every wired context that supports a Prisma slice
   * (today: Finance, Feature Registry, Security, Customer 360 — each via their own `prisma?`/
   * `tenantId?`-presence composition branch) receives it, since `deps` is passed straight through
   * to every `wireX(deps)` call below; absent ⇒ every context stays in-memory, unchanged from
   * before this field existed. The other 35 wired contexts have no Prisma composition branch of
   * their own yet and are unaffected either way — this does not add one for them.
   */
  readonly prisma?: Database;
  /**
   * Wave 1c: the live membership read behind Customers > Segments. Absent ⇒ the Prisma adapter when
   * `prisma` is set, else the explicit "unavailable" one (503) — never an empty list.
   */
  readonly customerSegmentQuery?: CustomerSegmentQuery;
  /**
   * PA-1: the per-merchant store facts behind the platform Merchant 360. Absent ⇒ the Prisma query when
   * `prisma` is set, else every fact `unavailable / not_configured` (never zero). Tests inject a fake.
   */
  readonly platformMerchantFacts?: PlatformMerchantFactsPort;
  /** Required alongside `prisma` (ADR-0008) by every context that reads it. */
  readonly tenantId?: string;
  /**
   * WP-14 (T14.2): the platform-operator tenant. Passed straight through to `wireLicensing(deps)`,
   * whose controller refuses plan/subscription/billing writes from any other tenant. Absent ⇒ single
   * tenant deployment. `createAdminHttpApi` sets it under `TENANT_MODE=multi` (fail-closed).
   */
  readonly platformTenantId?: string;
  /** Plan 1A: e.g. `morbeh.store`; new shops get `<slug>.<this>`. */
  readonly platformStoreDomain?: string;
  /**
   * Project 1: the licensing plan key new stores start their trial on (`DEFAULT_PLAN_KEY`). Unset, or
   * naming a plan with no published version ⇒ self-serve sign-up is refused.
   */
  readonly defaultPlanKey?: string;
  /** Plan 1A: verifies custom domains' DNS; absent ⇒ custom domains stay pending. */
  readonly dnsVerifier?: DnsVerifier;
  /**
   * What `dnsVerifier` accepts (`STOREFRONT_CNAME_TARGET` / `STOREFRONT_IPV4`), so the Domains screen
   * tells a merchant exactly the record that will verify. A plain value — never a tenant. Absent ⇒
   * no target to show (`{ cname: null, ipv4: [] }`).
   */
  readonly storefrontDnsTarget?: StorefrontDnsTargetInput;
  /** In-memory Security only (tests/dev): Identity subject refs treated as known, so an owner can be registered offline. */
  readonly knownSubjects?: readonly string[];
  /**
   * Gates Orders' admin backoffice `markOrderPaid` action against Payments (Sprint A1 Task 5).
   * Passed straight through to `wireOrders(deps)` below; defaults to Orders' own always-verify
   * in-memory stub when absent — no behavior change for existing callers/tests.
   */
  readonly paymentVerification?: PaymentVerificationPort;
  /**
   * Order operations Part 2: whose name a timeline line shows. Absent ⇒ Security's
   * `principals.display_name` when `prisma` is present (`PrismaStaffDirectoryAdapter`), else no names
   * ("Staff"). Passed straight through to `wireOrders` like the other Orders ports.
   */
  readonly staffDirectory?: StaffDirectoryPort;
  /**
   * TEST SEAM (wave 3a-2, A2.4): proves a staff stock write names a real product/variant and an active location of
   * the tenant, and a tracked variant, before any stock is touched. Absent ⇒ the catalog + warehouse-registry
   * adapter.
   */
  readonly stockTargetValidator?: StockTargetValidator;
  /**
   * TEST SEAM (wave 3a-2, plan W3a-D5): the display names of the staff on a stock-history page, resolved in ONE
   * batched lookup. Absent ⇒ `principals.display_name` when `prisma` is present, else nobody resolves ("Staff").
   */
  readonly actorLabelReader?: ActorLabelReader;
  /**
   * TEST SEAM (wave 3b-1b T1-C): the order numbers of the orders named by system `order_shipment` rows on a stock
   * history page, resolved in ONE batched, tenant-scoped lookup. Absent ⇒ `orders.orders` when `prisma` is present,
   * else nothing resolves (the history shows "Shipped" without a number).
   */
  readonly orderNumberReader?: OrderNumberReader;
  /**
   * TEST SEAM (wave 3a-2, plan-review-3 R6): a product's FULL current variant set, read once per history request
   * that names a product and a variant. Absent ⇒ the catalog-backed adapter.
   */
  readonly stockProductVariantsReader?: StockProductVariantsReader;
  /**
   * Gates Returns' `DecideResolution` staff-decided refund amount against the order's refundable
   * ceiling (Phase A.1, F-04). Passed straight through to `wireReturns(deps)` below; defaults to
   * Returns' own always-verify in-memory stub when absent — no behavior change for existing
   * callers/tests.
   */
  readonly refundVerification?: RefundVerificationPort;
  /**
   * Executes an approved Returns refund against Payments (Phase A.3). Passed straight through to
   * `wireReturns(deps)` below; defaults to Returns' own offline no-op stub when absent — no
   * behavior change for existing callers/tests. Named distinctly from `payments` below (Licensing's
   * unrelated, differently-shaped billing-collection port of the same name).
   */
  readonly paymentsPort?: ReturnsPaymentsPort;
  /**
   * Production MFA provider resolver (C2-4). Passed straight through to `wireSecurity(deps)` below;
   * absent ⇒ Security's own in-memory reference TOTP stub (hardcoded validCode), same as before this
   * field existed. `apps/runtime/src/api.ts` refuses to boot outside `local` without a real one.
   */
  readonly mfaProviders?: MfaProviderResolver;
  /**
   * Plan 1B-1: the durable password provider, passed straight through to `wireSecurity(deps)`.
   * Absent ⇒ Security's in-memory reference provider (tests/local), as before.
   */
  readonly passwordAuthProvider?: AuthenticationProviderPort & PasswordRegistrar;
  /** Plan 1B-2: the platform's own token issuer; absent ⇒ staff login/JWKS answer 503. */
  readonly staffTokenIssuer?: NativeTokenIssuer;
  /**
   * Wave 1e: true only when the injected totp provider is the real one AND `MFA_TOTP_KEY` is set
   * (`apps/runtime` decides). Passed straight through to `wireSecurity(deps)` (gates starting a
   * setup) and, with `staffTokenIssuer`, decides the "code step is available" capability. Absent ⇒ false.
   */
  readonly mfaConfigured?: boolean;
  /**
   * Wave 1f (D25/D31): the runtime rule `STAFF_TWO_STEP=required`. Two-step is then mandatory for every
   * staff and merchant sign-in, but ONLY when the code step is available (`staffTokenIssuer` + `mfaConfigured`):
   * the rule never locks anyone out of a server that can't ask for a code. Absent/false ⇒ Wave 1e behaviour.
   */
  readonly staffTwoStepRequired?: boolean;
  /** Plan 1C: the platform's one email sender; absent ⇒ forgot-password answers 202 and sends nothing. */
  readonly emailSender?: EmailSender;
  /**
   * Wave 2b2 (D45/D46): a store's customer mail NEVER goes through `emailSender` (Morbeh's own
   * account, for Morbeh -> merchant/staff mail only). It goes through the store's own email connection:
   * `emailVault` seals the merchant's key (absent: saving a connection answers 503 NOT_CONFIGURED and
   * nothing is sent) and `emailProvider` calls the merchant's own provider with THEIR key.
   */
  readonly emailVault?: EmailConnectionVault;
  readonly emailProvider?: StoreEmailProvider;
  /** Wave 2b2 Task 3: mailbox (SMTP) accounts may be connected and used (`EMAIL_SMTP_ENABLED`). */
  readonly smtpEnabled?: boolean;
  /**
   * Wave 3b-1b-2: `PARTIAL_FULFILLMENT_ENABLED`, read once at boot. Absent/false ⇒ capacity is still
   * enforced but a SECOND quantity-consuming fulfilment of an order is refused
   * (`PARTIAL_FULFILLMENT_DISABLED`).
   */
  readonly partialFulfillmentEnabled?: boolean;
  /**
   * Wave 1d: a sender that REALLY delivers (Resend). Staff invitations are sent only through it, and only
   * with `adminPublicUrl`; absent ⇒ inviting answers 503 NOT_CONFIGURED before anything is written. Kept
   * apart from `emailSender` on purpose: that one may be the logging fallback (reset requests still answer
   * 202 there), which must never pretend an invitation was delivered.
   */
  readonly staffInviteEmailSender?: EmailSender;
  /** Plan 1C: public origin of admin-web, used to build the reset link (e.g. https://admin.example.com). */
  readonly adminPublicUrl?: string;
  /** Plan 1C: where reset tokens live; passed straight through to `wireSecurity(deps)`. Absent ⇒ in-memory. */
  readonly passwordResetTokens?: PasswordResetTokenStore;
  /** Plan 1B-2: staff session/token lifetime in seconds (default 7200). */
  readonly staffTokenTtlSeconds?: number;
  /**
   * Production PSP-backed billing collection for Licensing (M2-3). Passed straight through to
   * `wireLicensing(deps)` below; absent ⇒ Licensing's own always-succeeds in-memory stub, same as
   * before this field existed. `apps/runtime/src/api.ts` refuses to boot outside `local` without a
   * real one.
   */
  readonly payments?: PaymentsPort;
  /**
   * TEST SEAM: an already-wired Licensing to serve instead of building one from `deps`. It exists so
   * a test can feed the SAME Licensing instance from another context's consumer and then read it
   * back through the real admin HTTP routes (`apps/runtime`'s usage-metering e2e). Production never
   * sets it: `apps/runtime/src/api.ts` passes no `licensing`, so `wireLicensing(deps)` runs as before.
   */
  readonly licensing?: WiredLicensing;
  /**
   * Charging a merchant's saved card off-session on Morbeh's own PSP account (G-74 (1)). Passed
   * straight through to `wireLicensing(deps)`; present ⇒ renewals collect through the stored card and
   * the card-enrolment / token-callback use cases exist. Absent ⇒ unchanged.
   */
  readonly storedMethodBilling?: StoredMethodBillingDeps;
  /**
   * Production Finance-ledger settlement posting for Licensing (M2-3). Passed straight through to
   * `wireLicensing(deps)` below; absent ⇒ Licensing's own no-op in-memory stub. Same boot guard as
   * `payments` above.
   */
  readonly financeLedger?: FinanceLedgerPort;
  /**
   * Production object-storage adapter for the Media Library (M2-2). Passed straight through to
   * `wireMediaLibrary(deps)` below; absent ⇒ Media's own `InMemoryObjectStorage` (`exists()` always
   * `true`, `getDownloadUrl()` a URL template that never points at real storage), same as before
   * this field existed. `apps/runtime/src/api.ts` refuses to boot outside `local` while the
   * resolved adapter is still that in-memory stub.
   */
  readonly objectStorage?: ObjectStoragePort;
  /**
   * Where the public media bucket is served from (`MEDIA_PUBLIC_BASE_URL`, Plan 2C-3). Passed straight
   * through to `wireMediaLibrary(deps)`; absent ⇒ product-image uploads answer 503 and no image url is
   * ever produced.
   */
  readonly publicMediaBaseUrl?: string;
  /**
   * Whether the Media Library may still sign an existing asset whose key is not tenant-prefixed
   * (G-68). Default `"refuse"`; `createAdminHttpApi` passes `"allow"` under `TENANT_MODE=single` so
   * existing rows keep working, and `"refuse"` under multi. Registration is strict either way.
   */
  readonly legacyStorageKeys?: LegacyStorageKeys;
  /**
   * Production PSP adapter for Payments (C2-2). Passed straight through to `wirePayments(deps)`
   * below; absent ⇒ Payments' own `InMemoryPaymentProvider` (`verifyWebhook()` always `true`, every
   * money operation a no-op), same as before this field existed. `apps/runtime/src/api.ts` refuses
   * to boot outside `local` without a real one.
   */
  readonly paymentProvider?: PaymentProvider;
  /**
   * WP-13: the payment providers registered from outside Payments (a key, declared capabilities, a
   * factory each — see `ProviderRegistration`), and the vault merchants' secrets are sealed with.
   * Both pass straight through to `wirePayments(deps)`; absent ⇒ only the built-in providers /
   * an in-memory STUB vault that `apps/runtime` refuses outside `local`.
   */
  readonly providerRegistrations?: readonly ProviderRegistration[];
  readonly paymentCredentialVault?: PaymentCredentialVault;
  /**
   * Lead Site Part D1: the real envelope vault ad platform tokens are sealed with (`apps/runtime` builds it from
   * `AD_PLATFORM_CREDENTIALS_KEK_REF`). Absent ⇒ the ad-platform connections refuse to store a token
   * (503), never a stub. Consumed when the admin mounts the connections (Task 5).
   */
  readonly adPlatformCredentialVault?: CredentialVaultPort;
  /**
   * Lead Site Part D1 (Task 4): re-syncs the shop's tracking destinations after a connection changes
   * (`apps/runtime` builds it over the same tables and vault). Absent ⇒ a save syncs nothing. Consumed when the
   * admin mounts the connections (Task 5).
   */
  readonly adPlatformDeliverySync?: DeliverySyncPort;
  /**
   * Lead Site Part D1 (Task 5): overrides the credential policy of the ad platform connections. Absent ⇒ the
   * default of `wireAdPlatforms`: with `prisma` a stub vault never stores a token (`require_real_vault`);
   * without it (tests, local in-memory) a stub is allowed. A test seam; the runtime never passes it.
   */
  readonly adPlatformCredentialPolicy?: CredentialPolicy;
  /**
   * Stage 5 (audit remediation, C-03 partial): the 4 outbound ports Orders' `RequestPaymentCapture`/
   * `RequestFulfillment` use-cases call. Passed straight through to `wireOrders(deps)` below;
   * absent ⇒ Orders' own offline in-memory stubs, no behavior change for existing callers/tests.
   * `apps/runtime/src/api.ts` refuses to boot outside `local` while any integration port below is
   * still unresolved.
   */
  readonly paymentPort?: OrdersPaymentPort;
  readonly inventoryPort?: OrdersInventoryPort;
  readonly shippingPort?: OrdersShippingPort;
  readonly notifications?: OrdersNotificationPort;
  /** G-126: voids the payment of an order cancelled before it was paid. Defaults to the real adapter over Payments. */
  readonly paymentVoid?: OrdersPaymentVoidPort;
  /** G-130: cancels the open fulfillment order of a cancelled order. Defaults to the real adapter over Fulfillment. */
  readonly fulfillmentCancel?: OrdersFulfillmentCancelPort;
  /** G-130: releases the stock held for a cancelled order. Defaults to the real adapter over Inventory. */
  readonly stockRelease?: OrdersStockReleasePort;
  /**
   * Wave 3b-1b (R7), a TEST SEAM the runtime never passes: wraps the real single-transaction cleanup runner
   * that BOTH cancellation constructions (Orders' cancel and Checkout's lost-race release) are built over.
   * The default is the real runner untouched; a test wraps it to observe the call or to make it fail and
   * prove cancellation still succeeds with the reservations kept.
   */
  readonly wrapStockCleanupRunner?: (real: StockCleanupRunner) => StockCleanupRunner;
  /**
   * Wave 3b-1b-3 (T3b), a TEST SEAM the runtime never passes: wraps the REAL returns stock coordinator (the port
   * Returns' accept decision and its accept preview run through). The default is the real coordinator untouched; a test
   * wraps it to observe the call, or replaces it, e.g. with a refusing port. Like `wrapStockCleanupRunner`, nothing here
   * names a tenant at construction time (`tenant-mode-guard.ts`).
   */
  readonly wrapReturnStockPort?: (real: ReturnStockPort) => ReturnStockPort;
  /**
   * Stage 5 (audit remediation, C-03 partial): the 5 orchestration ports Checkout's
   * `ValidateCheckout`/`RequestTaxCalculation`/`RequestShippingQuote`/`ValidatePromotion`/
   * `SelectShipping` use-cases call. Passed straight through to `wireCheckout(deps)` below; absent
   * ⇒ Checkout's own offline in-memory stubs, no behavior change for existing callers/tests.
   */
  readonly pricingValidation?: PricingValidationPort;
  readonly inventoryValidation?: InventoryValidationPort;
  /** Plan 3C (G-114): reserves the order's stock when it is placed. Defaults to the real adapter over Inventory. */
  readonly stockReservation?: CheckoutStockReservationPort;
  /** Plan 3C: cancels an order whose stock could not be reserved. Defaults to the real adapter over Orders. */
  readonly orderCancellation?: CheckoutOrderCancellationPort;
  readonly taxCalculation?: TaxCalculationPort;
  readonly shippingCalculation?: ShippingCalculationPort;
  /**
   * Plan 3C: wire the REAL shipping and tax adapters into Checkout — the shop's shipping zones and
   * rates, and its own tax settings, with each line's weight / `taxable` read from Catalog.
   * Defaults to `true` whenever production persistence (`prisma`) is present, `false` otherwise: tests
   * and local runs without a database keep Checkout's offline stubs (a fixed Standard 5 / Express 15
   * quote, no tax) unless they ask for the real ones. An explicit `taxCalculation` /
   * `shippingCalculation` above always wins. The runtime passes `true` outright.
   */
  readonly realShippingAndTax?: boolean;
  readonly promotionValidation?: PromotionValidationPort;
  /**
   * Phase 2: records each discount's use once an order is placed. Absent ⇒ the real
   * `DiscountUsageAdapter` over Promotions + Coupons.
   */
  readonly discountUsage?: DiscountUsagePort;
  /**
   * Order operations Part 4: tells Orders a draft order's checkout became an order. Absent ⇒ the real
   * `DraftOrderCompletionAdapter` over Orders.
   */
  readonly draftCompletion?: DraftOrderCompletionPort;
  /**
   * C-2: the outbound seam `CompleteCheckout` uses to materialize an order from a completed
   * session. Passed straight through to `wireCheckout(deps)` below; absent ⇒ Checkout's own
   * `InMemoryOrderCreationAdapter` (fabricates a deterministic `orderRef`, never persists
   * anything). The real adapter over Orders' `CreateOrderFromCheckout` is a separate task — this
   * field exists so tests (and, later, that adapter) can override the fallback the same way the
   * 5 orchestration ports above do.
   */
  readonly orderCreation?: OrderCreationPort;
  /**
   * Defence in depth for one-order-per-checkout: looks up the session's live order before one is created.
   * Absent ⇒ the real adapter over Orders whenever the order creation is the real one (a caller that
   * substitutes a stub `orderCreation` has no real order to find and keeps no lookup).
   */
  readonly existingOrderLookup?: ExistingOrderLookupPort;
  /** Wave 2a: overrides the Identity-backed recording of the shopper's marketing opt-in (tests). */
  readonly marketingConsent?: ShopperMarketingConsentPort;
  /** WP-13: overrides for the checkout-to-Payments seams (tests). Absent ⇒ the real adapters over Payments. */
  readonly paymentMethods?: PaymentMethodPort;
  readonly paymentInitiation?: PaymentInitiationPort;
  /**
   * Stage 5 (audit remediation, C-03 partial): the 3 outbound reference-only ports Payments'
   * lifecycle use-cases call. Passed straight through to `wirePayments(deps)` below; absent ⇒
   * Payments' own offline in-memory stubs, no behavior change for existing callers/tests. Named
   * `paymentsNotifications` (not `notifications`) — Orders' `notifications` above is a structurally
   * different `NotificationPort`, and this single `deps` object is threaded into both `wireOrders`
   * and `wirePayments` unchanged, so the two fields cannot share a name and type.
   */
  readonly ordersPort?: PaymentsOrdersPort;
  readonly financePort?: PaymentsFinancePort;
  readonly paymentsNotifications?: PaymentsNotificationPort;
  /** Wave 2b: the shipping-confirmation mail (named apart from `notifications`/`paymentsNotifications`: one deps object feeds every context). */
  readonly fulfillmentNotifications?: FulfillmentNotificationPort;
  /** Wave 3b-1b: overrides the order-line reader that validates refs on new fulfilments (tests). */
  readonly fulfillmentOrderLines?: OrderLinesPort;
  /** Wave 2b: announces a placed order (confirmation + staff new-order). Absent ⇒ the real adapter. */
  readonly orderPlaced?: OrderPlacedPort;
  /** SF-1 (D1): overrides the real cart consumption after an order is placed (tests). Absent ⇒ the real adapter over Cart. */
  readonly cartConsumption?: CartConsumptionPort;
  /** SF-1 (A5b): overrides the guard that proves the bound cart still matches the checkout (tests). Absent ⇒ the real adapter over Cart, independent of any `cartConsumption` override. */
  readonly cartSnapshot?: CartSnapshotPort;
  /**
   * G-72: dispatches the "complete your account" / "you already have an account" signup emails.
   * Absent ⇒ `LoggingSignupEmailAdapter` (logs instead of sending), same as before this field
   * existed. `apps/runtime/src/api.ts` refuses to boot outside `local` while the resolved adapter
   * is still that logging one — see `assertProductionSignupEmailConfigured`. A real provider
   * (Resend/SendGrid/SES/...) is deliberately out of scope (D4); this is the seam for one.
   */
  readonly signupEmail?: SignupEmailPort;
  /**
   * G-72: the storefront's public origin, used to build the signup-completion link
   * (`${storefrontPublicUrl}/account/signup/complete?token=...`). Absent ⇒ `http://localhost:3000`
   * (matches the storefront's own `RUNTIME_API_URL` local-default convention).
   */
  readonly storefrontPublicUrl?: string;
  /**
   * TEST SEAM (Project 4): the storefront password hasher. Absent ⇒ the real scrypt hasher. Route tests
   * pass a fast fake so 21 unlock attempts do not cost 21 scrypt runs.
   */
  readonly onlineStorePasswordHasher?: StorefrontPasswordHasher;
  /**
   * Lead Site Part C: the once-per-session claim store behind the lead form. Production passes the
   * Redis-backed ledger (`apps/runtime`); absent ⇒ Leads composes an in-memory ledger (tests/dev).
   */
  readonly leadEmissionLedger?: LeadEmissionLedgerPort;
  /**
   * TEST SEAM (Lead Site Part C): the shop facts (site type, currency) Leads reads. Absent ⇒ the
   * tenancy-backed adapter. Route tests inject one that rejects or answers a fixed site type.
   */
  readonly leadsShopFacts?: ShopFactsPort;
  /**
   * Tracking P2-D9: sends a saved lead to the tracking pipeline as a server `form_submitted` event. Production passes
   * the outbox adapter (`apps/runtime`, only while `TRACKING_INGEST_ENABLED`); absent ⇒ leads stay `pending`.
   */
  readonly leadTracking?: LeadTrackingPort;
}

export interface WiredAdmin {
  /** The one clock of this graph, for a read whose answer depends on the time (what a refund still holds). */
  readonly now: () => Date;
  /** Wave 3b-1b-2: whether partial-quantity fulfilment is active (`PARTIAL_FULFILLMENT_ENABLED`). */
  readonly partialFulfillmentEnabled: boolean;
  /** Products screen → Catalog. */
  readonly products: ProductsAdminController;
  readonly collections: CollectionsAdminController;
  /** Inventory screen → Inventory. */
  readonly inventory: InventoryAdminController;
  /** Target validation of the staff stock writes (receive / adjust / transfer), run by the route handlers. */
  readonly stockTargets: StockTargetValidator;
  /** The staff-name lookup of the stock history (one batched call per page). */
  readonly actorLabels: ActorLabelReader;
  /** The order-number lookup of the stock history's system shipment rows (one batched call per page). */
  readonly orderNumbers: OrderNumberReader;
  /** Orders screen → Orders. */
  readonly orders: OrdersAdminController;
  /** Orders → an order → Refund. */
  readonly orderRefundPage: OrderRefundPageAdminController;
  /** Wave 3b-3: Shopify's "Cancel order". */
  readonly orderCancel: OrderCancelAdminController;
  readonly orderEdit: OrderEditAdminController;
  /** Order operations Part 4: Orders → Drafts. */
  readonly draftOrders: DraftOrdersAdminController;
  /** Customers screen → Identity. */
  readonly customers: CustomersAdminController;
  /** Customers > Segments screen → Identity's definitions + the live membership query (Wave 1c). */
  readonly customerSegments: CustomerSegmentsAdminController;
  /** Settings > Users and permissions → Security's staff use cases + the store directory (Wave 1d). */
  readonly staff: StaffAdminController;
  /**
   * Wave 1d (D13): the ONE access control both guards use — this facade's `AdminGuard` and the HTTP
   * transport's — so a deactivation or role change bites on every route within 30 seconds, or at once on
   * the instance that made it (`StaffAdminController` invalidates it).
   */
  readonly liveAccessControl: LiveStaffAccessControl;
  /**
   * Customer 360 screen → Customer-360's read side (Sprint S1 — Customer-360's first
   * admin-transport wiring). Read-only, no outbox exposed beyond a no-op drain (in-memory slice
   * only, same as `wireIdentity`/`wireFinance` — the Prisma slice is drained by CDC) — same reason
   * `analytics` below is excluded from the `contexts` drain array.
   */
  readonly customer360: Customer360AdminController;
  /** Users/Organizations/Memberships screens → Identity's Access slice (Sprint 4.1). */
  readonly access: AccessAdminController;
  /** Automation screen → Automation (Sprint S1 — Automation's first admin-transport wiring). */
  readonly automation: AutomationAdminController;
  /**
   * Analytics screen → Analytics' semantic-layer catalog (Sprint S1 — Analytics' first
   * admin-transport wiring). Read-only, no outbox,
   * so it is intentionally excluded from the `contexts` drain array.
   */
  readonly analytics: AnalyticsAdminController;
  /** Discounts + Coupons screens → Pricing. */
  readonly pricing: PricingAdminController;
  /** Cart screen → Cart (Sprint 4.5 — Cart's first admin-transport wiring). */
  readonly cart: CartAdminController;
  /** Checkout screen → Checkout (Sprint 4.6 — Checkout's first admin-transport wiring). */
  readonly checkout: CheckoutAdminController;
  /** Payments screen → Payments (Sprint 4.8 — Payments' first admin-transport wiring). */
  readonly payments: PaymentsAdminController;
  /** Fulfillment screen → Fulfillment (Sprint 4.9 — Fulfillment's first admin-transport wiring). */
  readonly fulfillment: FulfillmentAdminController;
  /** Shipping screen → Shipping (Sprint 4.10 — Shipping's first admin-transport wiring). */
  readonly shipping: ShippingAdminController;
  /** Plan 3C: Settings → Shipping and delivery (zones and rates). */
  readonly shippingZones: ShippingZonesAdminController;
  readonly carrierSettings: CarrierSettingsAdminController;
  readonly carrierShipping: CarrierShippingAdminController;
  /** Returns screen → Returns (Sprint 4.11 — Returns' first admin-transport wiring). */
  readonly returns: ReturnsAdminController;
  /** Reviews screen → Reviews (Sprint S1 — Reviews' first admin-transport wiring). */
  readonly reviews: ReviewsAdminController;
  /** Search screen → Search (Sprint S1 — Search's first admin-transport wiring). */
  readonly search: SearchAdminController;
  /**
   * Security screen (Identity & Credentials slice) → Security (Sprint S1.5.1 — Security's first
   * admin-transport wiring). Security's ~80-method controller is split across multiple
   * `Security*AdminController` slices, each its own S1.5.x sub-milestone, all sharing the single
   * `wireSecurity()` composition below.
   */
  readonly securityIdentity: SecurityIdentityAdminController;
  /** Security screen (Sessions & Authentication slice) → Security (Sprint S1.5.2). */
  readonly securitySessions: SecuritySessionsAdminController;
  /** Security screen (Authorization slice) → Security (Sprint S1.5.3). */
  readonly securityAuthorization: SecurityAuthorizationAdminController;
  /** Security screen (Secrets slice) → Security (Sprint S1.5.4). */
  readonly securitySecrets: SecuritySecretsAdminController;
  /** Security screen (Security Operations slice) → Security (Sprint S1.5.5). */
  readonly securityOperations: SecurityOperationsAdminController;
  /** Security screen (AI Governance slice) → Security (Sprint S1.5.6, last of the six sub-milestones). */
  readonly securityAiGovernance: SecurityAiGovernanceAdminController;
  /** Notifications screen → Notifications (Sprint 4.12 — Notifications' first admin-transport wiring). */
  readonly notifications: NotificationsAdminController;
  /** Wave 2b: Settings > Notifications (sender, templates, preview, test-send). */
  readonly notificationSettings: NotificationSettingsAdminController;
  /** Wave 2b (D43): authenticate the store's own sending domain. */
  readonly emailConnection: EmailConnectionAdminController;
  /** Wave 2b: the draft order "Send invoice" customer mail (best effort, after the link is issued). */
  readonly draftInvoiceNotifications: DraftInvoiceNotificationAdapter;
  /** Finance screen → Finance (ADR-0024). */
  readonly finance: FinanceAdminController;
  /** Plan 3C: Settings → Taxes and duties. */
  readonly taxes: TaxSettingsAdminController;
  /** Content Blocks screen → Content (Sprint 5.4 — Content's first admin-transport wiring). */
  readonly content: ContentAdminController;
  /** Coupons screen → Coupons (Sprint S1 — Coupons' first admin-transport wiring). */
  readonly coupons: CouponsAdminController;
  /** Experiments screen → Experimentation (Sprint S1 — Experimentation's first admin-transport wiring). */
  readonly experimentation: ExperimentationAdminController;
  /** Feature Flags screen → Feature Flags (Sprint S1 — Feature Flags' first admin-transport wiring). */
  readonly featureFlags: FeatureFlagsAdminController;
  /** Feature Registry screen → Feature Registry (Sprint S1 — Feature Registry's first admin-transport wiring). */
  readonly featureRegistry: FeatureRegistryAdminController;
  /** Promotions screen → Promotions (Sprint S1 — Promotions' first admin-transport wiring). */
  readonly promotions: PromotionsAdminController;
  /** Discounts screen → one Shopify-style facade over Promotions + Coupons (Phase 2). */
  readonly discounts: DiscountsAdminController;
  /** Recommendations screen → Recommendations (Sprint S1 — Recommendations' first admin-transport wiring). */
  readonly recommendations: RecommendationsAdminController;
  /** Reporting screen → Reporting (Sprint S1 — Reporting's first admin-transport wiring). */
  readonly reporting: ReportingAdminController;
  /** Localization screen → Localization (Sprint 5.4 — Localization's first admin-transport wiring). */
  readonly localization: LocalizationAdminController;
  /** Loyalty screen → Loyalty (Sprint S1 — Loyalty's first admin-transport wiring). */
  readonly loyalty: LoyaltyAdminController;
  /** SEO screen → SEO (Sprint 5.4 — SEO's first admin-transport wiring). */
  readonly seo: SeoAdminController;
  /** Component Library screen → Components (Sprint 5.4 — Components' first admin-transport wiring). */
  readonly components: ComponentsAdminController;
  /** Theme System screen → Theme (Sprint 5.4 — Theme's first admin-transport wiring). */
  readonly theme: ThemeAdminController;
  /** Experience Builder screen → Experience (Sprint 5.4 — Experience's first admin-transport wiring). */
  readonly experience: ExperienceAdminController;
  /** Dynamic Pages screen → Pages (Sprint 5.4 — Pages' first admin-transport wiring). */
  readonly pages: PagesAdminController;
  /** Online Store → Themes / Preferences (Project 4). Guarded; tenant per call. */
  readonly onlineStore: OnlineStoreAdminController;
  /** Media Library screen → Media Library extension (Sprint 5.4 — Media's first admin-transport wiring). */
  readonly mediaLibrary: MediaLibraryAdminController;
  /**
   * Plan 2C-3: media ids → images (url, alt, size) in one tenant-scoped read. Used by the product,
   * order, cart and checkout readers; it authorizes nothing itself — the route that calls it does.
   */
  readonly mediaImages: ResolveMediaImages;
  /** Tenancy screen → Tenancy (Sprint 5.5/5.6 — Tenancy's first admin-transport wiring). */
  readonly tenancy: TenancyAdminController;
  /**
   * PA-1: platform staff's read-only Merchant 360 (profile, owner, domains, store facts, setup progress).
   * Closures only — see `PlatformMerchant360Ports`; the tenant-mode guard walks this graph.
   */
  readonly platformMerchant360: PlatformMerchant360AdminController;
  /** Plan 3C: relabels the shop's variant prices when the store currency changes. */
  readonly storeCurrency: StoreCurrencyRelabelAdapter;
  /** T10.6: a tenant's lifecycle status straight from the source of truth (the gate caches it). */
  readonly tenantAvailability: (tenantId: string) => Promise<TenantAvailability>;
  /**
   * Order operations Part 3: the shop's domains — what a recovery link's absolute URL is built from.
   * Tenancy's raw controller (the tenancy exemption, ADR-0014); it authorizes nothing itself — the
   * route that calls it does (`orders:recover_checkout`).
   */
  readonly shopDomains: (tenantId: string) => Promise<readonly ShopDomainLike[]>;
  /** T10.6: runs / inspects a tenant's security baseline (idempotent, resumable). */
  readonly tenantProvisioner: TenantProvisioner;
  /** Licensing screen → Licensing (Sprint 5.5/5.6 — Licensing's first admin-transport wiring). */
  readonly licensing: LicensingAdminController;
  /**
   * The scope Morbeh's own billing rows (subscriptions, invoices, saved cards) live under:
   * `deps.platformTenantId`, or — in a single-tenant deployment — the request's own tenant. A FUNCTION
   * on purpose: the tenant-mode-guard walks the admin graph for fields named `tenantId`, and a
   * function is not walked. The merchant billing routes pair it with `context.tenantId` as the ref.
   */
  readonly platformScope: (requestTenantId: string) => string;
  /**
   * Project 1: self-serve merchant sign-up (store, owner, settings, trial, session), resumable per
   * email. Built from closures over the raw Tenancy/Licensing/Security wiring — no controller objects
   * — so the tenant-mode guard's graph walk finds nothing under it.
   */
  readonly merchantOnboarding: MerchantOnboarding;
  /**
   * The store a merchant email belongs to (the staff directory), for the public merchant sign-in and
   * reset routes. A FUNCTION on purpose, like `platformScope`: the tenant-mode guard does not walk it.
   */
  readonly findStoreForEmail: (
    email: string,
  ) => Promise<{ readonly shopId: string; readonly status: string } | null>;
  /** Wishlist screen → Wishlist (Sprint S1 — Wishlist's first admin-transport wiring). */
  readonly wishlist: WishlistAdminController;
  /** Leads inbox screens → Leads (Lead Site Part C). */
  readonly leads: LeadsAdminController;
  /** Settings → Ad platforms → Ad platforms (Lead Site Part D1). */
  readonly adPlatforms: AdPlatformsAdminController;
  /**
   * The storefront's customer authentication surface (T5.17) → Security + Identity. Deliberately
   * NOT a `*AdminController`: it is gated by {@link CustomerGuard} (valid customer session) rather
   * than `AdminGuard` (staff principal + ABAC permission), and it is the only place a `customerRef`
   * is derived for a public route. `public-auth-routes.ts` is its transport; T5.19/T5.18-write reuse
   * its `requireSession` seam rather than building a second one.
   */
  readonly customerAuth: CustomerAuthAdminController;
  /** Plan 1B-2: native staff sign-in (password → role keys → platform-signed token) and JWKS. */
  readonly staffAuth: StaffAuthAdminController;
  /** Plan 1B-2: the parts of Security the staff login and the owner bootstrap drive directly. */
  readonly securityWiring: Pick<
    WiredSecurity,
    "security" | "identityDirectory" | "passwordRegistrar"
  >;
  /** Drains every wired context's outbox once; returns the total number of events published. */
  readonly drainOutbox: () => Promise<number>;
  /** Integration-event types delivered so far across all wired contexts (for demonstration/tests). */
  readonly deliveredEventTypes: readonly string[];
  /**
   * The read-only framework-agnostic controllers backing the explicitly-public storefront routes
   * (Sprint 9 hardening, A1g) — the SAME controllers `products`/`pricing`/`inventory` above wrap,
   * exposed here WITHOUT a guard. A public route's authorization is "this route is declared public
   * in code" (reviewed once, here), not an RBAC decision against a fabricated anonymous principal —
   * the latter would either silently over-grant under `AllowAllAccessControl` or silently 403 under
   * Keto (no policy ever grants a "public" principal anything), neither of which is what "public"
   * means. No new read logic, no new persistence — reuses `catalog`/`pricing`/`inventory`'s existing
   * `list()` use cases verbatim.
   *
   * `collections` was previously excluded here on the grounds that Sprint 7.0 §13 deferred
   * Collection's *admin* surface. That reasoning does not transfer: this is the public read surface,
   * `ListCollections` + `CollectionController.list` already exist and are already wired into
   * `wireCatalog`, and the storefront has been calling `/api/v1/public/collections` since Phase 8.1
   * against a route that never existed. Exposing the read here adds no admin surface and does not
   * un-defer Sprint 7.0 §13 — Collection still has no guarded write route anywhere.
   */
  readonly publicReads: {
    readonly stockValidation: InventoryValidationPort;
    readonly activeWarehouseIds: (tenantId: string) => Promise<ReadonlySet<string>>;
    readonly products: ProductController;
    readonly categories: CategoryController;
    readonly collections: CollectionController;
    readonly prices: PriceController;
    readonly inventory: InventoryController;
    /**
     * Cart's read (`get`) is public the same way Products/Categories/Collections/Prices/Inventory
     * are — a shopper's own cart page has no admin credentials to present. The full
     * `CartController` is reused verbatim (same convention as the others above, e.g. `products:
     * catalog.products`): only `GET /public/carts/:cartId` (`public-cart-routes.ts`) actually calls
     * into it, and that route calls `.get()` exclusively — it does not expose `create`/`add`/etc.
     */
    readonly cart: CartController;
    /**
     * Checkout's guest surface. Same reasoning as `cart` above: a shopper completing checkout has
     * no admin credentials, so the raw `CheckoutController` is exposed here and
     * `public-checkout-routes.ts` enforces ownership itself via `sessionRef` before every call.
     * The guarded `CheckoutAdminController` remains the only path for the authenticated
     * back-office surface (`checkout-routes.ts`).
     *
     * This property lives on `publicReads` even though checkout writes. Keep it here rather than
     * inventing a `publicWrites` — `publicReads.cart` already holds a controller whose write
     * methods are used by `public-cart-routes.ts`, and one seam is easier to audit than two.
     */
    readonly checkout: CheckoutController;
    /**
     * Plan 3C: the countries the shop's shipping zones ship to (`{ countries, restOfWorld }`) — all the
     * storefront's country select needs. A function, not the zones controller: the public side can ask this
     * one question and nothing else about the shop's shipping setup.
     */
    readonly shippableCountries: (tenantId: string) => Promise<AdminResponse>;
    /**
     * The thank-you page's order number: the number of ONE order, tenant scoped, and nothing else about
     * it (not the Order). A closure, like `shippableCountries`, so the public side can ask this one
     * question; `public-checkout-routes.ts` calls it only with the order of a session it has already
     * proved the caller owns, never with an id the caller supplied. `null` when the order is not found.
     */
    readonly orderNumberOf: (tenantId: string, orderId: string) => Promise<string | null>;
    /**
     * Reviews' guest read surface (T5.18 — product review display). Same reasoning as `cart`/
     * `checkout` above: every route in `reviews-routes.ts` goes through the guarded
     * `ReviewsAdminController`, which requires a `Principal` — a storefront shopper has none. The
     * raw, unguarded `ReviewsController` is exposed here instead, and `public-reviews-routes.ts`
     * calls only `.listByProduct()`, filtering to `status: "published"` itself before mapping to
     * `PublicReviewDto` (that DTO omits `customerRef`/`status`/`productRef`/`reportCount` —
     * privacy/moderation fields that must never reach an anonymous caller).
     */
    readonly reviews: ReviewsController;
    /**
     * Security's raw controller (T5.17). Same reasoning as `cart`/`checkout`/`reviews` above, with
     * one addition specific to this context: every route in `security-sessions-routes.ts` requires a
     * staff `Principal` holding `security:authenticate`/`security:establish_session`/etc., and a
     * shopper logging in has neither — nor should logging in as a customer ever require an *admin*
     * permission grant. Only `CustomerAuthAdminController` calls into this, and only the
     * session/authentication slice of it (`authenticate`, `introspectSessionSubject`,
     * `refreshSession`, `revokeSession`, `revokeAllSessions`, `registerPrincipal`); the guarded
     * `Security*AdminController`s remain the only path to the operator console's surface.
     */
    readonly security: SecurityController;
    /**
     * Identity's raw `CustomerController` (T5.17) — registration (`/public/auth/register`) and the
     * session → principal → customer resolution `CustomerGuard` performs on every request. The
     * guarded `CustomersAdminController` (`customers:read`/`customers:register`) stays the only path
     * for the back-office Customers screen.
     */
    readonly customers: CustomerController;
    /**
     * Wishlist's customer-facing surface (T5.17 Part B). Same reasoning as `reviews` above: every
     * route in `wishlist-routes.ts` goes through the guarded `WishlistAdminController`, which
     * requires a staff `Principal` holding `wishlist:*` — a shopper managing their own wishlist has
     * none, and granting them an admin permission would be far worse than not having one.
     * `public-wishlist-routes.ts` calls the raw controller and scopes EVERY call by the
     * `customerRef` `CustomerGuard` resolved, never by one from the request.
     */
    readonly wishlist: WishlistController;
    /**
     * Loyalty's customer-facing read surface (T5.19). Same reasoning as `wishlist` above: every
     * route in `loyalty-routes.ts` requires a staff `Principal` holding `loyalty:*`, and a shopper
     * checking their own points balance has none. `public-loyalty-routes.ts` calls only
     * `.getByCustomer()`, scoped by the `customerRef` `CustomerGuard` resolved — never an `accountId`
     * from the request. Unlike Wishlist, no account is created on first access: `loyalty:open` stays
     * an admin/system-triggered action, so a customer with none yet gets an honest 404.
     */
    readonly loyalty: LoyaltyController;
    /**
     * Project 4: the storefront shell, the lock state and the unlock check — closures taking the
     * request's tenant (spec "Composition"); `public-online-store-routes.ts` is their only caller.
     */
    readonly onlineStore: OnlineStorePublicReads;
    /**
     * Lead Site Part C: Leads' raw controller for the lead form's anonymous submit. Same reasoning as
     * `reviews`/`wishlist` above: the guarded `LeadsAdminController` needs a staff `Principal`, and a
     * visitor has none. `public-leads-routes.ts` calls only `.submit()`, with the request's tenant, a
     * `.strict()` body that carries none, and its own rate limits.
     */
    readonly leads: LeadsController;
    /**
     * Lead Site Part D1: the shop's enabled ad platforms' PUBLIC ids (pixel ids, measurement id), for the
     * storefront's browser tags (D2). A closure taking the request's tenant; `public-ad-platforms-routes.ts`
     * is its only caller. Never a token, test event code or sealed value.
     */
    readonly adPlatforms: {
      readonly publicView: (tenantId: string) => Promise<AdminResponse>;
    };
    /**
     * Online Store Part 2: the storefront's published `/pages/<handle>` pages, one by handle and
     * the list (at most 500). Closures taking the request's tenant, never the Pages controller
     * (ADR-0014); `public-content-routes.ts` is their only caller and maps each page to its
     * public DTO. A draft, archived, unknown or non-`/pages/` page is 404 `PAGE_NOT_FOUND`.
     */
    readonly pages: {
      readonly byHandle: (tenantId: string, handle: string) => Promise<AdminResponse>;
      readonly list: (tenantId: string) => Promise<AdminResponse>;
    };
    /**
     * Order operations Part 4: the three draft operations the invoice link and the post-completion
     * bookkeeping need with no staff principal (the shopper opening an invoice, Checkout reporting a
     * paid draft). Nothing else of Orders is reachable here; the guarded `draftOrders` facade stays the
     * only staff path.
     */
    readonly draftOrders: Pick<
      OrderController,
      "getDraftOrder" | "setDraftCheckout" | "completeDraftFromCheckout"
    >;
  };
  /**
   * The PSP webhook ingress seam (C2-2/C2-6). A webhook has no admin Bearer token — its
   * authentication IS `paymentProvider.verifyWebhook`, so unlike every other Payments action it
   * cannot go through the guarded `PaymentsAdminController` facade (which, per its own doc comment,
   * deliberately excludes `recordWebhook` as "saga/PSP-internal, not exposed"). Same reasoning as
   * `publicReads` above: the unguarded, framework-agnostic controller + the PSP port, exposed so a
   * `public: true` route can verify the signature itself before recording anything.
   */
  /**
   * The carrier webhook ingress seam (spec 9a.1). Like `paymentsWebhook`, a carrier presents no Bearer
   * token: its authentication IS `verify` (the tenant's webhook secret), checked by a `public: true` route.
   * `mirrorFulfillment` is the best-effort follow-up onto the fulfillment order (Ruling 25).
   */
  readonly carrierWebhooks: {
    readonly verify: ShippingController["verifyCarrierWebhook"];
    readonly record: ShippingController["recordWebhook"];
    readonly mirrorFulfillment: FulfillmentController["mirrorShipmentStatus"];
    readonly logger?: { warn(message: string, meta: Record<string, string>): void };
  };
  readonly paymentsWebhook: {
    readonly recordWebhook: PaymentController["recordWebhook"];
    /**
     * WP-13 (ADR-0014): verified against the RECEIVING TENANT's own provider credentials, resolved
     * per request — not a process-wide provider. `false` for anything unauthenticated.
     */
    readonly verifyWebhook: PaymentController["verifyWebhook"];
  };
  /**
   * The per-request payment-provider resolver, exposed ONLY so `apps/runtime`'s production boot guard
   * can ask what really backs each method. Nothing at request time reaches a provider through this.
   */
  readonly paymentProviders: PaymentProviderResolver;
  /**
   * The DNS target custom domains must point at (`deps.storefrontDnsTarget`), read by
   * `GET /store/domains`. A plain config value, the same for every shop.
   */
  readonly storefrontDnsTarget: StorefrontDnsTarget;
}

interface DrainableContext {
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
}

/**
 * Composition root for the admin application. Wires the Phase-1 admin screens (Products, Inventory,
 * Orders, Customers, Discounts/Coupons) to their owning contexts by composing each context and
 * exposing a screen-oriented facade. Framework-agnostic (no HTTP server) — an HTTP/RPC transport
 * adapter for the frozen admin UI is deferred. Adds no business behaviour; each context keeps its own
 * in-memory persistence + outbox. Serializer/id/clock are injected and shared across contexts.
 */
export function wireAdmin(deps: AdminWiringDeps): WiredAdmin {
  // Plan 2C-3: Media is wired first because Catalog asks it whether an attached asset is the tenant's own.
  const mediaLibrary = wireMediaLibrary(deps);
  const catalog = wireCatalog({ ...deps, mediaLookup: mediaLibrary.images });
  // Wave 3a-2 T3: the Inventory page reads variants through the catalog; the port is inventory's own, the adapter ours.
  const inventory = wireInventory({
    ...deps,
    stockVariantSource: new CatalogStockVariantSource(catalog.products),
  });
  // Phase 3 Task 12 (C-3): `notifications` must exist before `ordersDeps` below is built — Orders
  // cannot receive a real NotificationPort adapter built from `notifications` if `notifications`
  // doesn't exist yet. Moved here (alongside `inventory` above) from its previous position much
  // further down (it used to be wired long after `orders`).
  // Wave 2b: the store profile is read through closures over cells filled once Tenancy and the Online
  // store are wired below (a closure, not the controller: the multi-tenant boot check walks the graph).
  const storeProfileCells: {
    tenancy?: Pick<TenancyController, "getStoreSettings">;
    onlineStore?: Pick<OnlineStoreController, "getPreferences">;
    customers?: Pick<CustomerController, "getCustomer">;
  } = {};
  const storeProfile = new StoreProfileAdapter(
    {
      getStoreSettings: (tenantId) => {
        if (storeProfileCells.tenancy === undefined) {
          throw new Error("StoreProfileAdapter: Tenancy requested before wireTenancy() completed");
        }
        return storeProfileCells.tenancy.getStoreSettings(tenantId);
      },
    },
    {
      getPreferences: (input) => {
        if (storeProfileCells.onlineStore === undefined) {
          throw new Error(
            "StoreProfileAdapter: Online store requested before wireOnlineStore() completed",
          );
        }
        return storeProfileCells.onlineStore.getPreferences(input);
      },
    },
  );
  const notifications = wireNotifications(deps, {
    store: storeProfile,
    // Customer mail goes only through the store's own email connection (D46); there is no platform sender here.
    ...(deps.emailVault === undefined ? {} : { emailVault: deps.emailVault }),
    ...(deps.emailProvider === undefined ? {} : { emailProvider: deps.emailProvider }),
    ...(deps.smtpEnabled === undefined ? {} : { smtpEnabled: deps.smtpEnabled }),
    // Customer name, address and language are read when a mail is sent, through a closure over the
    // Identity cell (Identity is wired after Notifications). The logger gets short codes only.
    recipients: new CustomerRecipientResolver({
      getCustomer: (input) => {
        if (storeProfileCells.customers === undefined) {
          throw new Error(
            "CustomerRecipientResolver: Identity requested before wireIdentity() completed",
          );
        }
        return storeProfileCells.customers.getCustomer(input);
      },
    }),
    log: adminLogger,
  });
  // Wave 2b: orders Checkout placed and undid for lack of stock were never announced, so cancelling
  // them sends no "canceled" mail.
  const unannouncedOrders = new UnannouncedOrders();
  // Phase 3 Task 12 (C-3): real `InventoryPort`/`NotificationPort` adapters for Orders' outbound
  // ports, wired here (after `inventory`/`notifications` above) rather than left to `wireOrders`'s
  // own `deps.inventoryPort ?? new InMemoryInventoryAdapter()` / `deps.notifications ?? new
  // InMemoryNotificationAdapter()` fallbacks — same `checkoutDeps` convention Tasks 9-11 established
  // for Checkout, just for Orders instead.
  //
  // `OrdersInventoryAdapter` needs to read the SAME order's line items `wireOrders` itself manages,
  // but it is also one of `wireOrders`'s own inputs (`ordersDeps.inventoryPort` below) — the real
  // `OrderController` does not exist yet at this point. `ordersControllerCell` breaks that cycle
  // with a one-shot lazy forwarding object (not a second, state-disconnected `OrderController`
  // instance): built empty here, pointed at the real controller right after `wireOrders(ordersDeps)`
  // returns below. Every actual caller of `requestReservation` runs only after `wireAdmin` has fully
  // returned, so the cell is always populated by the time it matters. This is NOT the
  // Orders<->Payments composition cycle `paymentPort` needs a workaround for (two DIFFERENT `wireX`
  // calls each needing the other's controller, deferred to a later dispatch) — it is Orders' own
  // inbound port needing Orders' own outbound read surface, resolved entirely inside this single
  // `wireOrders` call.
  const ordersControllerCell: { controller?: Pick<OrderController, "getOrder"> } = {};
  // WP-13: Orders' payment adapter needs the order's checkout session to learn which method the
  // shopper selected. Checkout is wired AFTER Orders, so it is reached through the same lazy-cell idiom.
  const checkoutControllerCell: { controller?: Pick<CheckoutController, "get"> } = {};
  const lazyOrdersController: Pick<OrderController, "getOrder"> = {
    getOrder: (input) => {
      if (ordersControllerCell.controller === undefined) {
        throw new Error(
          "OrdersInventoryAdapter: OrderController requested before wireOrders() completed",
        );
      }
      return ordersControllerCell.controller.getOrder(input);
    },
  };
  // Phase 3 Task 12b (C-3): a real `PaymentPort` adapter for Orders' `RequestPaymentCapture`, over
  // Payments' `createIntentLifecycle`/`captureLifecycle` chain. Unlike `ordersControllerCell` above
  // (Orders' own inbound port needing Orders' own outbound read surface, resolved entirely inside
  // this single `wireOrders` call), this is a genuine cross-context CYCLE: `OrdersPaymentAdapter`
  // needs Payments' `PaymentController`, but `wirePayments(deps)` runs well after `wireOrders(
  // ordersDeps)` below (`payments` is wired further down, alongside `checkout`) — and a LATER task
  // will make Payments need Orders' own controller for its own `ordersPort`, so neither `wireX` call
  // can unconditionally run first. Same one-shot lazy forwarding object idiom as
  // `ordersControllerCell`/`lazyOrdersController`, just resolving a two-context cycle instead of a
  // same-context self-reference: built empty here, pointed at the real `PaymentController` right
  // after `wirePayments(deps)` returns further down. Every real caller of
  // `paymentPort.requestCapture` runs only after `wireAdmin()` fully returns, long after both
  // `wireOrders` and `wirePayments` have completed, so the cell is always populated by the time it
  // matters.
  const paymentsControllerCell: {
    controller?: Pick<
      PaymentController,
      | "createIntentLifecycle"
      | "captureLifecycle"
      | "getMerchantPaymentSettings"
      | "getPaymentIntent"
      | "voidIntent"
    >;
  } = {};
  const lazyPaymentsController: Pick<
    PaymentController,
    | "createIntentLifecycle"
    | "captureLifecycle"
    | "getMerchantPaymentSettings"
    | "getPaymentIntent"
    | "voidIntent"
  > = {
    getMerchantPaymentSettings: (input) => {
      if (paymentsControllerCell.controller === undefined) {
        throw new Error("PaymentController requested before wirePayments() completed");
      }
      return paymentsControllerCell.controller.getMerchantPaymentSettings(input);
    },
    getPaymentIntent: (input) => {
      if (paymentsControllerCell.controller === undefined) {
        throw new Error("PaymentController requested before wirePayments() completed");
      }
      return paymentsControllerCell.controller.getPaymentIntent(input);
    },
    voidIntent: (input) => {
      if (paymentsControllerCell.controller === undefined) {
        throw new Error("PaymentController requested before wirePayments() completed");
      }
      return paymentsControllerCell.controller.voidIntent(input);
    },
    createIntentLifecycle: (input) => {
      if (paymentsControllerCell.controller === undefined) {
        throw new Error(
          "OrdersPaymentAdapter: PaymentController requested before wirePayments() completed",
        );
      }
      return paymentsControllerCell.controller.createIntentLifecycle(input);
    },
    captureLifecycle: (input) => {
      if (paymentsControllerCell.controller === undefined) {
        throw new Error(
          "OrdersPaymentAdapter: PaymentController requested before wirePayments() completed",
        );
      }
      return paymentsControllerCell.controller.captureLifecycle(input);
    },
  };
  // G-130: Fulfillment is wired AFTER Orders, so cancelling an order reaches it through the same
  // one-shot lazy cell as Payments above (it cancels EVERY open fulfilment of the order: `listByOrder`); it is filled right after `wireFulfillment(deps)` below, long
  // before any order can be cancelled.
  const fulfillmentControllerCell: {
    controller?: Pick<FulfillmentController, "listByOrder" | "advance">;
  } = {};
  // Wave 3b-1b (R7): the stock cleanup needs Fulfillment's repository AND Orders' — both wired later — so the
  // runner behind the cancellation adapters is a lazy cell, filled right after `wireFulfillment`. Calling it
  // earlier throws, and `OrdersStockReleaseAdapter` swallows that (the cancel-cleanup consumer retries).
  const stockCleanupCell: { runner?: StockCleanupRunner } = {};
  const lazyStockCleanupRunner: StockCleanupRunner = {
    run: (tenantId, orderId) => {
      if (stockCleanupCell.runner === undefined) {
        throw new Error(
          "OrdersStockReleaseAdapter: cleanup requested before wireFulfillment() completed",
        );
      }
      return stockCleanupCell.runner.run(tenantId, orderId);
    },
  };
  const lazyFulfillmentController: Pick<FulfillmentController, "listByOrder" | "advance"> = {
    listByOrder: (input) => {
      if (fulfillmentControllerCell.controller === undefined) {
        throw new Error("FulfillmentController requested before wireFulfillment() completed");
      }
      return fulfillmentControllerCell.controller.listByOrder(input);
    },
    advance: (input) => {
      if (fulfillmentControllerCell.controller === undefined) {
        throw new Error("FulfillmentController requested before wireFulfillment() completed");
      }
      return fulfillmentControllerCell.controller.advance(input);
    },
  };
  const staffDirectory: StaffDirectoryPort =
    deps.staffDirectory ??
    (deps.prisma === undefined
      ? new InMemoryStaffDirectory()
      : new PrismaStaffDirectoryAdapter({ prisma: deps.prisma }));
  const orderNotifications =
    deps.notifications ??
    new OrdersNotificationAdapter(notifications.notifier, lazyOrdersController, unannouncedOrders);
  const paymentVoid = deps.paymentVoid ?? new OrdersPaymentVoidAdapter(lazyPaymentsController);
  const ordersDeps = {
    ...deps,
    inventoryPort:
      deps.inventoryPort ??
      new OrdersInventoryAdapter(
        catalog.products,
        inventory.inventory,
        inventory.warehouseRepository,
        inventory.inventoryItemRepository,
        lazyOrdersController,
      ),
    // Wave 2b: the generic "status changed" mail is gone (D41); cancellation mails `order_canceled`.
    notifications: orderNotifications,
    // G-126: cancelling an unpaid order cancels its payment intent too (best-effort).
    paymentVoid,
    // G-130: cancelling an order cancels its open fulfillment order and releases its held stock.
    fulfillmentCancel:
      deps.fulfillmentCancel ?? new OrdersFulfillmentCancelAdapter(lazyFulfillmentController),
    stockRelease: deps.stockRelease ?? new OrdersStockReleaseAdapter(lazyStockCleanupRunner),
    paymentPort:
      deps.paymentPort ??
      new OrdersPaymentAdapter(lazyPaymentsController, async (orderId, tenantId) => {
        // WP-13: the method comes from the shopper's own selection on the order's checkout session —
        // never a default. An order with no such selection (e.g. created by an operator, not through
        // checkout) has no method to charge through, so this refuses instead of choosing one.
        const orderResponse = await ordersControllerCell.controller?.getOrder({
          tenantId,
          orderId,
        });
        const checkoutRef =
          orderResponse !== undefined && orderResponse.status === 200
            ? (orderResponse.body as { checkoutRef?: string }).checkoutRef
            : undefined;
        if (checkoutRef === undefined || checkoutControllerCell.controller === undefined) {
          return undefined;
        }
        const sessionResponse = await checkoutControllerCell.controller.get({
          tenantId,
          checkoutSessionId: checkoutRef,
        });
        return sessionResponse.status === 200
          ? (sessionResponse.body as CheckoutSession).paymentSelection?.provider
          : undefined;
      }),
    staffDirectory,
  };
  const orders = wireOrders(ordersDeps);
  ordersControllerCell.controller = orders.orders;
  const identity = wireIdentity(deps);
  storeProfileCells.customers = identity.customers;
  const customer360 = wireCustomer360(deps);
  const pricing = wirePricing(deps);
  const finance = wireFinance({ ...deps, postingAccounts: DEFAULT_FINANCE_POSTING_ACCOUNTS });
  // Plan 3C: wired before Checkout, whose real shipping adapter quotes the shop's zones.
  const shipping = wireShipping({
    ...deps,
    // Waves 3b-3 and 3b-4a: no carrier label for an order that was cancelled or edited meanwhile. Everything it uses
    // is built below.
    labelGate: async (tenantId, fulfillmentRef, cash, tx) => {
      if (deps.prisma !== undefined) await setTenantScope(tx as TransactionClient, tenantId);
      return labelGateOf(
        {
          fulfilments: fulfillment.fulfillmentOrders,
          orders: orders.orderRepository,
          lockOrder,
        },
        { tenantId, fulfillmentRef, ...cash },
        tx,
      );
    },
  });
  const automation = wireAutomation(deps);
  const analytics = wireAnalytics();
  const cart = wireCart(deps);
  // Phase 3 Task 11 (C-3): `promotions` must exist before `checkoutDeps` below is built — Checkout
  // cannot receive a real PromotionValidationPort adapter built from `promotions` if `promotions`
  // doesn't exist yet. Moved here (alongside `catalog`/`inventory`/`pricing` above, all wired
  // early for the same reason) from its previous position after `checkout` further down.
  const promotions = wirePromotions(deps);
  // Phase 2: Checkout's discount adapters read and redeem coupons, so Coupons is wired here too.
  const coupons = wireCoupons(deps);
  // Phase 3 Task 9 (C-3, closes H-1), re-pointed by Plan 2C-1 (closes G-94): a real
  // PricingValidationPort over the Catalog VARIANT price — the one price source, the same one the
  // cart routes charge — wired here rather than left to `wireCheckout`'s own
  // `deps.pricingValidation ?? new InMemoryPricingValidationAdapter()` fallback. The fallback there
  // stays reachable for callers who want to override it (e.g. tests), but `wireAdmin` itself no
  // longer boots Checkout against the offline stub by default.
  //
  // Phase 3 Task 10 (C-3): same treatment for InventoryValidationPort, wired here (after
  // `inventory` above) rather than left to `wireCheckout`'s own
  // `deps.inventoryValidation ?? new InMemoryInventoryValidationAdapter()` fallback.
  //
  // Phase 3 Task 11 (C-3): same treatment for PromotionValidationPort, wired here (after
  // `catalog`/`promotions` above) rather than left to `wireCheckout`'s own
  // `deps.promotionValidation ?? new InMemoryPromotionValidationAdapter()` fallback.
  //
  // Task 17a (C-2): a real `OrderCreationPort` adapter over Orders' `CreateOrderFromCheckout`,
  // wired here (after `orders` above) rather than left to `wireCheckout`'s own
  // `deps.orderCreation ?? new InMemoryOrderCreationAdapter()` fallback.
  const realShippingAndTax = deps.realShippingAndTax ?? deps.prisma !== undefined;
  // SF-1: carts are real in every composition (in-memory or Prisma), so these two ports are not behind
  // the `orderCreation` stub guard below; a stub `orderCreation` with a fabricated cart ref just logs.
  const cartAdapter = new CartConsumptionAdapter(cart.cart);
  const checkoutDeps = {
    ...deps,
    cartConsumption: deps.cartConsumption ?? cartAdapter,
    cartSnapshot: deps.cartSnapshot ?? cartAdapter,
    ...(realShippingAndTax
      ? {
          // Plan 3C: the shop's own zones/rates and tax settings, lines resolved from Catalog.
          taxCalculation:
            deps.taxCalculation ??
            new CheckoutTaxCalculationAdapter(catalog.products, finance.taxes),
          shippingCalculation:
            deps.shippingCalculation ??
            new CheckoutShippingQuoteAdapter(catalog.products, shipping.zones),
        }
      : {}),
    pricingValidation:
      deps.pricingValidation ?? new CatalogPricingValidationAdapter(catalog.products),
    inventoryValidation:
      deps.inventoryValidation ??
      new InventoryValidationAdapter(
        catalog.products,
        inventory.inventory,
        inventory.warehouseRepository,
      ),
    promotionValidation:
      deps.promotionValidation ??
      new PromotionValidationAdapter(
        catalog.products,
        promotions.promotions,
        coupons.coupons,
        deps.clock,
      ),
    discountUsage:
      deps.discountUsage ?? new DiscountUsageAdapter(promotions.promotions, coupons.coupons),
    // Part 4: `orders` is wired above, so the real adapter needs no lazy cell.
    draftCompletion: deps.draftCompletion ?? new DraftOrderCompletionAdapter(orders.orders),
    orderCreation:
      deps.orderCreation ?? new OrderCreationAdapter(orders.orders, identity.customers),
    ...(deps.orderCreation === undefined || deps.existingOrderLookup !== undefined
      ? {
          existingOrderLookup:
            deps.existingOrderLookup ?? new CheckoutExistingOrderAdapter(orders.orders),
        }
      : {}),
    // Wave 2a: a ticked marketing box becomes a `shopper/checkout` consent record in Identity.
    marketingConsent:
      deps.marketingConsent ?? new ShopperMarketingConsentAdapter(identity.customers),
    // Plan 3C (G-114): the stock is held the moment the order is placed — the same Inventory logic
    // RequestFulfillment uses later (so that later call finds the reservation and adds none), with the
    // real release (G-130) and Orders' own cancellation behind it. Both read the REAL order, so they are
    // the default only while the order is created for real; a caller that substitutes a stub
    // `orderCreation` (fabricated order refs) has no order to reserve for and keeps its own choice.
    ...(deps.orderCreation === undefined || deps.stockReservation !== undefined
      ? {
          stockReservation:
            deps.stockReservation ??
            new CheckoutStockReservationAdapter(
              new OrdersInventoryAdapter(
                catalog.products,
                inventory.inventory,
                inventory.warehouseRepository,
                inventory.inventoryItemRepository,
                orders.orders,
              ),
              new OrdersStockReleaseAdapter(lazyStockCleanupRunner),
            ),
          orderCancellation:
            deps.orderCancellation ??
            new CheckoutOrderCancellationAdapter(orders.orders, unannouncedOrders),
          // Wave 2b: the order confirmation and the staff new-order mail, after the checkout commits.
          orderPlaced:
            deps.orderPlaced ??
            new OrderPlacedNotificationAdapter(notifications.notifier, orders.orders),
        }
      : {}),
  };
  const checkout = wireCheckout({
    ...checkoutDeps,
    paymentMethods:
      deps.paymentMethods ?? new CheckoutPaymentMethodsAdapter(lazyPaymentsController),
    paymentInitiation:
      deps.paymentInitiation ??
      new CheckoutPaymentInitiationAdapter(lazyPaymentsController, orders.orders),
  });
  checkoutControllerCell.controller = checkout.checkout;
  // Phase 3 Task 13 (C-3): real `ordersPort`/`paymentsNotifications` adapters for Payments'
  // outbound `notifyBestEffort` calls (`reportPaymentOutcome`/`notify`), wired here rather than
  // left to `wirePayments`'s own `deps.ordersPort ?? new InMemoryOrdersAdapter()` /
  // `deps.paymentsNotifications ?? new InMemoryNotificationAdapter()` fallbacks — same
  // `checkoutDeps`/`ordersDeps` convention Tasks 9-12 established for the other contexts.
  //
  // Unlike `paymentPort` above (Task 12b, the reverse Orders -> Payments direction), no
  // deferred-ref/lazy-cell trick is needed here: `orders` (line ~520) is wired well before this
  // point, so `orders.orders`, the real, already-built `OrderController`, can be passed directly
  // into `PaymentsOrdersAdapter`'s constructor.
  //
  // `financePort` is deliberately left untouched (Payments' own `deps.financePort ?? new
  // InMemoryFinanceAdapter()` fallback stays in effect) — not because Finance posts every one of
  // these ledger entries (it doesn't yet: Task 17b registered Finance's `OrdersPaidConsumer` on
  // `orders.order.paid` via apps/runtime/src/worker.ts, but the two consumers this port actually
  // shadows — `PaymentsCapturedConsumer`/`RefundsIssuedConsumer` in
  // services/finance/src/interfaces/finance-consumers.ts, over
  // payments.payment_intent.captured/.refunded — are still not registered with the Kafka consumer
  // fleet. That's an open gap, tracked as a separate follow-up, not something this phase closes)
  // but because a synchronous adapter here would be a second, uncoordinated write path over the
  // ledger the consumer fleet already writes. Full reasoning: apps/runtime/src/api.ts's
  // `assertProductionIntegrationPortsConfigured` doc comment.
  const paymentsDeps = {
    ...deps,
    ordersPort: deps.ordersPort ?? new PaymentsOrdersAdapter(orders.orders),
    paymentsNotifications:
      deps.paymentsNotifications ??
      new PaymentsNotificationAdapter(
        notifications.notifier,
        orders.orders,
        orders.refundRequestRepository,
      ),
  };
  const payments = wirePayments(paymentsDeps);
  // Populates `paymentsControllerCell` (see its declaration above, alongside `ordersDeps`) — from
  // this point on, `lazyPaymentsController`/`OrdersPaymentAdapter` resolve to the real
  // `PaymentController` instead of throwing.
  paymentsControllerCell.controller = payments.payments;
  const fulfillment = wireFulfillment({
    ...deps,
    // Wave 2b: "your order is on its way" once a shipment has its tracking number.
    fulfillmentNotifications:
      deps.fulfillmentNotifications ??
      new FulfillmentNotificationAdapter(notifications.notifier, orders.orders),
    // Wave 3b-1b-2: the lines are read INSIDE the locked create transaction, from the Orders repository.
    orderLines:
      deps.fulfillmentOrderLines ??
      new RefundSettlingOrderLines({
        lines: new OrdersTxLinesAdapter(orders.orderRepository),
        requests: orders.refundRequestRepository,
        orders: orders.orderRepository,
        intents: payments.intents,
        // Built below: it reads the fulfilments wired here.
        settlement: { reconcile: (input, tx) => refundSettlement.reconcile(input, tx) },
        clock: deps.clock,
      }),
    partialFulfillmentEnabled: deps.partialFulfillmentEnabled === true,
  });
  fulfillmentControllerCell.controller = fulfillment.fulfillment;
  // R7 (synchronous half) + the worker's future consumers: ONE coordinator over the repositories of both
  // contexts and Inventory's tx-aware use cases. Production locks the Orders row in the caller's transaction;
  // the in-memory graph has no locks (its stores share no journal across contexts — test/dev only).
  const lockOrder = (tx: unknown, tenantId: string, orderId: string): Promise<LockedOrderState> => {
    if (deps.prisma !== undefined)
      return lockOrderForStock(tx as TransactionClient, tenantId, orderId);
    return orders.orderRepository.findById(orderId, tenantId).then((order) => ({
      exists: order !== null,
      open: order !== null && isOpenOrder(order.history),
    }));
  };
  const stockCleanup = new OrderStockCleanup({
    fulfilments: fulfillment.fulfillmentOrders,
    orders: orders.orderRepository,
    ledger: inventory.adjustmentLog,
    commit: inventory.commitFulfillmentStock,
    release: inventory.releaseOrderReservations,
    lockOrder,
  });
  const returnsSettlement = new OrderShipmentSettlement({
    fulfilments: fulfillment.fulfillmentOrders,
    settlement:
      deps.prisma !== undefined
        ? new PrismaOrderShipmentSettlementReader()
        : new LedgerOnlySettlementReader(inventory.adjustmentLog),
  });
  const orderRefAliases =
    deps.prisma !== undefined ? new PrismaOrderRefAliasReader() : new CanonicalOnlyAliasReader();
  // Tenant warehouse names for the preview and the location refusal: one bulk read in the caller's transaction (Prisma),
  // its twin over the in-memory registry otherwise.
  const returnsWarehouseNames: WarehouseNameReader =
    deps.prisma !== undefined
      ? new PrismaWarehouseNameReader()
      : new InMemoryWarehouseNameReader(inventory.warehouseRepository);
  const refundRestock = new OrderRefundRestock({
    restock: inventory.restockReturnedItems,
    shipments: returnsSettlement,
    aliases: orderRefAliases,
    warehouseNames: returnsWarehouseNames,
  });
  // Wave 3b-2b: closes a refund staff asked for once its money is decided, and puts unshipped units back on sale.
  const refundSettlement = new OrderRefundSettlement({
    requests: orders.refundRequestRepository,
    orders: orders.orderRepository,
    fulfilments: fulfillment.fulfillmentOrders,
    ledger: inventory.adjustmentLog,
    release: inventory.releaseOrderUnits,
    restock: refundRestock,
    lockOrder,
  });
  const realStockCleanupRunner = createStockCleanupRunner({
    tenantUnitOfWork: inventory.tenantUnitOfWork,
    cleanup: stockCleanup,
  });
  stockCleanupCell.runner =
    deps.wrapStockCleanupRunner === undefined
      ? realStockCleanupRunner
      : deps.wrapStockCleanupRunner(realStockCleanupRunner);
  const recommendations = wireRecommendations(deps);
  const reporting = wireReporting(deps);
  // Wave 3b-1b-3: Returns reads the order's lines, history, aliases and shipment evidence itself, INSIDE the tenant
  // transaction that holds the order lock (one transaction machinery: Inventory's tenant unit of work).
  // `deps.shippingPort` is ORDERS' port (a different interface). Returns' own optional `shippingPort` (the legacy
  // `/receive` carrier verification) must never be satisfied by it, so it is dropped here; none exists in production, so
  // the legacy receipt stays an explicitly unverified staff receipt.
  const { shippingPort: _ordersShippingPort, ...returnsBaseDeps } = deps;
  void _ordersShippingPort;
  // Wave 3b-1b-3 (T3b): the REAL stock side of an accepted restock — one coordinator over Inventory's returns restock,
  // the Orders and Fulfilment reads and the shipment settlement, all in the SAME tenant transaction (and under the same
  // order lock) the return itself is saved in. There is no acceptance stub: a Prisma graph without it does not boot.
  const returnsRestock = inventory.restockReturnedItems;
  const returnsOrderReads = orders.orderRepository;
  const realReturnStock = new ReturnRestockCoordinator({
    lockOrder,
    restock: returnsRestock,
    preview: new ReturnAcceptPreviewProducer({
      restock: returnsRestock,
      settlement: returnsSettlement,
      orders: returnsOrderReads,
      warehouseNames: returnsWarehouseNames,
      // The Prisma default reads the ledger with raw SQL in the caller's tx; the in-memory graph's tx is a rollback
      // journal with no SQL client, so its twin reads the SAME adjustment log the graph's stock changes write to.
      ...(deps.prisma === undefined
        ? { readManualOverlap: createInMemoryManualOverlapReader(inventory.adjustmentLog) }
        : {}),
    }),
    orders: returnsOrderReads,
    settlement: returnsSettlement,
    warehouseNames: returnsWarehouseNames,
  });
  const returns = wireReturns({
    ...returnsBaseDeps,
    orders: new ReturnOrderFactsAdapter({
      lockOrder,
      orders: orders.orderRepository,
      fulfilments: fulfillment.fulfillmentOrders,
      ledger: inventory.adjustmentLog,
      aliases:
        deps.prisma !== undefined
          ? new PrismaOrderRefAliasReader()
          : new CanonicalOnlyAliasReader(),
    }),
    stock:
      deps.wrapReturnStockPort === undefined
        ? realReturnStock
        : deps.wrapReturnStockPort(realReturnStock),
    tenantUnitOfWork: inventory.tenantUnitOfWork,
  });
  const reviews = wireReviews(deps);
  const search = wireSearch(deps);
  const security = wireSecurity(deps);
  const content = wireContent(deps);
  const localization = wireLocalization(deps);
  const loyalty = wireLoyalty(deps);
  const seo = wireSeo(deps);
  const components = wireComponents(deps);
  const theme = wireTheme(deps);
  const experience = wireExperience(deps);
  const experimentation = wireExperimentation(deps);
  const featureFlags = wireFeatureFlags(deps);
  const featureRegistry = wireFeatureRegistry(deps);
  const pages = wirePages(deps);
  // T10.6: the platform tenant (WP-14) — and the deployment scope it is — cannot be suspended or
  // cancelled through the ordinary lifecycle: that would stop Morbeh billing anyone.
  const tenancy = wireTenancy({
    ...deps,
    protectedTenantIds: [deps.platformTenantId, deps.tenantId].filter(
      (id): id is string => id !== undefined && id !== "",
    ),
  });
  const licensing = deps.licensing ?? wireLicensing(deps);
  const wishlist = wireWishlist(deps);
  const liveAccessControl = new LiveStaffAccessControl({
    inner: deps.accessControl ?? new AllowAllAccessControl(),
    reader: securityStaffAccessReader(security.security),
    clock: deps.clock,
    // Live only under native sign-in (`staffTokenIssuer`): Security's tables are the staff source of truth
    // there. With an external IdP (Ory/Keto) staff live in the IdP and a Security lookup would lock them out.
    enabled: deps.staffTokenIssuer !== undefined,
  });
  const auditTrail = deps.auditTrail ?? new InMemoryAuditTrail();
  const guard = new AdminGuard({ accessControl: liveAccessControl, auditTrail, clock: deps.clock });
  const carrierOrders = new CarrierOrderAdapter({
    orders: orders.orders,
    payments: payments.payments,
    lineImageUrls: async (tenantId, lines) => {
      const images = await resolveLineImages(
        { mediaImages: mediaLibrary.images, publicReads: { products: catalog.products } } as Pick<
          WiredAdmin,
          "mediaImages" | "publicReads"
        >,
        tenantId,
        lines,
      );
      return new Map([...images].map(([key, image]) => [key, image?.url ?? null]));
    },
  });
  const carrierFulfillment = new CarrierFulfillmentAdapter(fulfillment.fulfillment);
  const carrierShipper = new ShipOrderWithCarrier({
    orders: carrierOrders,
    fulfillment: carrierFulfillment,
    shipping: shipping.shipping,
    history: new OrderFulfilmentHistory({
      tenantUnitOfWork: inventory.tenantUnitOfWork,
      aliases: orderRefAliases,
      fulfilments: fulfillment.fulfillmentOrders,
    }),
    lock: deps.distributedLock,
  });

  // ── T5.17 customer authentication (storefront) ──
  /**
   * Sliding customer-session lifetime. T5.16 §2 recommends ~30-120 minutes: long enough that an
   * ordinary shopping session is not interrupted, far short of `GUEST_SESSION_COOKIE`'s 30 days,
   * because this session carries a real identity rather than an anonymous cart token. Refreshed on
   * activity by `POST /public/auth/refresh` (`Session.refresh` rotates the token and extends the
   * window), so the window is idle-time, not total-time.
   */
  const CUSTOMER_SESSION_TTL_SECONDS = 60 * 60;
  const customerGuard = new CustomerGuard({
    security: security.security,
    customers: identity.customers,
  });
  /**
   * The offline/local {@link CustomerCredentialsPort} adapter, bound to the reference adapters
   * `wireSecurity` already builds and exposes on `WiredSecurity`. This is the composition-root seam
   * the port exists for — no credential handling is implemented here, both calls are one-line
   * delegations into Security's own machinery.
   *
   * **Two limitations, both inherited from those reference adapters and neither introduced here**
   * (recorded in full in `docs/plans/BLOCKERS.md`'s T5.17 entry):
   *
   * 1. Resolved by Plan 1B-1 whenever `passwordAuthProvider` is injected: passwords then go through
   *    `security.passwordRegistrar` into a durable, tenant-scoped, scrypt-hashed store. Only without
   *    it (tests/local) does `InMemoryPasswordAuthProvider` hold the account map in process memory,
   *    so credentials do not survive a restart and are not shared across replicas.
   * 2. `wireSecurity` returns its own in-memory `identityDirectory` on `WiredSecurity` even when a
   *    live one (Kratos) was injected, so `registerSubject` only takes effect on the in-memory
   *    branch. With a live directory the customer must already exist in it before registration —
   *    which is the correct production flow anyway (the IdP owns the subject), but it means this
   *    adapter is explicitly the local/offline one.
   *
   * A deployment with a real IdP replaces this whole object, not any part of the code above it.
   */
  const customerCredentials: CustomerCredentialsPort = {
    registerSubject: async (subjectRef) => {
      security.identityDirectory.register(subjectRef);
    },
    setPassword: async (identifier, password, principalExternalId, tenantId) => {
      await security.passwordRegistrar.setPassword({
        tenantId,
        identifier,
        password,
        principalExternalId,
      });
    },
  };
  // G-72: absent ⇒ the logging dev adapter, guarded out of production by
  // `apps/runtime/src/api.ts`'s `assertProductionSignupEmailConfigured`.
  // Wave 2b2 (D51): with the store email provider wired (production), sign-up mail goes through the
  // store's own connection and never through the platform's sender. The logging dev adapter remains
  // only when nothing is wired (tests, bare in-memory wiring) or a test injects its own.
  const signupEmail: SignupEmailPort =
    deps.signupEmail ??
    (deps.emailProvider === undefined
      ? new LoggingSignupEmailAdapter()
      : new StoreSignupEmailAdapter(notifications.storeMail, storeProfile));
  const signupCompletionUrlBase = `${deps.storefrontPublicUrl ?? "http://localhost:3000"}/account/signup/complete`;

  // Project 4. Every port is a closure (Ruling 13): no tenancy, media, catalog or pages object hangs
  // off onlineStore.
  // The fields are listed, never `...deps`: `deps.tenantId` must not reach this context (ADR-0014).
  const onlineStore = wireOnlineStore({
    serializer: deps.serializer,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    ...(deps.prisma === undefined ? {} : { prisma: deps.prisma }),
    imageRefs: mediaImageRefs(
      (ids, tenantId) => mediaLibrary.images.existingIds(ids, tenantId),
      (ids, tenantId) => mediaLibrary.images.execute({ ids, tenantId }),
    ),
    passwordHasher: deps.onlineStorePasswordHasher ?? scryptStorefrontPasswordHasher(),
    shopHost: tenancyShopHost((shopId) => tenancy.tenancy.listShopDomains({ shopId })),
    storeIdentity: tenancyStoreIdentity((tenantId) => tenancy.tenancy.getPublicStore(tenantId)),
    linkTargets: onlineStoreLinkTargets({
      products: (ids, tenantId) => catalog.products.getByIds({ ids, tenantId }),
      collections: (ids, tenantId) => catalog.collections.getByIds({ ids, tenantId }),
      pages: (ids, tenantId) => pages.pages.getByIds({ ids, tenantId }),
      searchProducts: (query, tenantId) =>
        catalog.products.list({ ...(query === "" ? {} : { query }), first: 20, tenantId }),
      searchCollections: (query, tenantId) =>
        catalog.collections.list({ ...(query === "" ? {} : { query }), first: 20, tenantId }),
      listPages: (tenantId) => pages.pages.listPages({ first: 100, tenantId }),
    }),
  });

  // Lead Site Part C. The shop facts are a closure over tenancy's public store view (ADR-0014 8f).
  const leads = wireLeads({
    clock: deps.clock,
    idGenerator: deps.idGenerator,
    shop:
      deps.leadsShopFacts ??
      tenancyShopFacts((tenantId) => tenancy.tenancy.getPublicStore(tenantId)),
    ...(deps.leadEmissionLedger === undefined ? {} : { ledger: deps.leadEmissionLedger }),
    ...(deps.prisma === undefined ? {} : { prisma: deps.prisma }),
    ...(deps.leadTracking === undefined ? {} : { tracking: deps.leadTracking }),
    logger: adminLogger,
  });

  // Lead Site Part D1. Only `controller` leaves this block: `internal` (opened secrets) is the delivery
  // side's, built separately by `apps/runtime` over the same tables, and is never reachable from here.
  const adPlatforms = wireAdPlatforms({
    clock: deps.clock,
    idGenerator: deps.idGenerator,
    ...(deps.adPlatformCredentialVault === undefined
      ? {}
      : { vault: deps.adPlatformCredentialVault }),
    ...(deps.adPlatformDeliverySync === undefined
      ? {}
      : { deliverySync: deps.adPlatformDeliverySync }),
    ...(deps.adPlatformCredentialPolicy === undefined
      ? {}
      : { credentialPolicy: deps.adPlatformCredentialPolicy }),
    ...(deps.prisma === undefined ? {} : { prisma: deps.prisma }),
  });

  const contexts: readonly DrainableContext[] = [
    catalog,
    inventory,
    orders,
    identity,
    pricing,
    finance,
    automation,
    cart,
    checkout,
    payments,
    fulfillment,
    shipping,
    promotions,
    recommendations,
    reporting,
    returns,
    reviews,
    search,
    security,
    notifications,
    content,
    coupons,
    localization,
    loyalty,
    seo,
    components,
    theme,
    experience,
    experimentation,
    featureFlags,
    featureRegistry,
    pages,
    mediaLibrary,
    onlineStore,
    tenancy,
    licensing,
    wishlist,
    leads,
  ];

  const tenantProvisioner = new TenantProvisioner({
    security: security.security,
    logger: adminLogger,
  });
  const codeStepAvailable = deps.staffTokenIssuer !== undefined && deps.mfaConfigured === true;
  const twoStepRequired = deps.staffTwoStepRequired === true && codeStepAvailable;
  const staffAuth = new StaffAuthAdminController({
    security: security.security,
    twoStepRequired,
    ...(deps.staffTokenIssuer === undefined ? {} : { issuer: deps.staffTokenIssuer }),
    sessionTtlSeconds: deps.staffTokenTtlSeconds ?? 7200,
    clock: deps.clock,
    ...(security.passwordReset === undefined ? {} : { passwordReset: security.passwordReset }),
    ...(deps.emailSender === undefined ? {} : { emailSender: deps.emailSender }),
    ...(deps.adminPublicUrl === undefined ? {} : { adminPublicUrl: deps.adminPublicUrl }),
    ...(deps.passwordAuthProvider instanceof HashedPasswordAuthProvider
      ? {
          passwordRegistrar: deps.passwordAuthProvider,
          credentialStore: deps.passwordAuthProvider.credentialStore,
        }
      : {}),
  });
  const merchantOnboarding = buildMerchantOnboarding({
    deps,
    tenancy: tenancy.tenancy,
    licensing: licensing.licensing,
    security,
    tenantProvisioner,
    staffAuth,
  });

  storeProfileCells.tenancy = tenancy.tenancy;
  storeProfileCells.onlineStore = onlineStore.controller;
  const tenancyAdmin = new TenancyAdminController({ tenancy: tenancy.tenancy, guard });
  const platformMerchantFacts: PlatformMerchantFactsPort =
    deps.platformMerchantFacts ??
    (deps.prisma === undefined
      ? new UnavailablePlatformMerchantFacts()
      : new PrismaPlatformMerchantFactsQuery({
          prisma: deps.prisma,
          clock: deps.clock,
          logger: adminLogger,
        }));
  const refundRequests = new OrderRefundRequests({
    settlement: refundSettlement,
    restock: refundRestock,
    requests: orders.refundRequestRepository,
    orders: orders.orderRepository,
    fulfilments: fulfillment.fulfillmentOrders,
    aliases: orderRefAliases,
    returns: returns.repository,
  });
  const orderRefundPage = new OrderRefundPageAdminController({
    orders: orders.orders,
    payments: payments.payments,
    requests: refundRequests,
    settlement: refundSettlement,
    stored: orders.refundRequestRepository,
    staff: staffDirectory,
    warehouseNames: returnsWarehouseNames,
    tenantUnitOfWork: inventory.tenantUnitOfWork,
    guard,
    clock: deps.clock,
  });

  return {
    now: () => deps.clock.now(),
    partialFulfillmentEnabled: deps.partialFulfillmentEnabled === true,
    collections: new CollectionsAdminController({
      collections: catalog.collections,
      products: catalog.products,
      guard,
    }),
    products: new ProductsAdminController({
      products: catalog.products,
      categories: catalog.categories,
      brands: catalog.brands,
      guard,
    }),
    inventory: new InventoryAdminController({
      inventory: inventory.inventory,
      warehouse: inventory.warehouse,
      guard,
      stockProductVariants:
        deps.stockProductVariantsReader ?? new CatalogStockProductVariantsReader(catalog.products),
    }),
    actorLabels:
      deps.actorLabelReader ??
      (deps.prisma === undefined
        ? new NoActorLabels()
        : new PrismaActorLabelReader({ prisma: deps.prisma })),
    orderNumbers:
      deps.orderNumberReader ??
      (deps.prisma === undefined
        ? new NoOrderNumbers()
        : new PrismaOrderNumberReader({ prisma: deps.prisma })),
    stockTargets:
      deps.stockTargetValidator ??
      new CatalogStockTargetValidator(catalog.products, inventory.warehouseRepository),
    orders: new OrdersAdminController({
      orders: orders.orders,
      fulfillment: fulfillment.fulfillment,
      payments: payments.payments,
      guard,
      clock: deps.clock,
    }),
    orderRefundPage,
    orderCancel: new OrderCancelAdminController({
      orders: orders.orders,
      payments: payments.payments,
      cancellations: new OrderCancellations({
        cancellations: orders.cancellationRepository,
        orders: orders.orderRepository,
        fulfilments: fulfillment.fulfillmentOrders,
        shipments: shipping.shipmentRepository,
        aliases: orderRefAliases,
        refunds: refundRequests,
        stock: stockCleanup,
        lockOrder,
        idGenerator: deps.idGenerator,
        clock: deps.clock,
      }),
      stored: orders.cancellationRepository,
      refundRequests: orders.refundRequestRepository,
      refundPage: orderRefundPage,
      notifications: orderNotifications,
      paymentVoid,
      staff: staffDirectory,
      tenantUnitOfWork: inventory.tenantUnitOfWork,
      guard,
      clock: deps.clock,
    }),
    orderEdit: new OrderEditAdminController({
      edits: new OrderEdits({
        edits: orders.editRepository,
        orders: orders.orderRepository,
        fulfilments: fulfillment.fulfillmentOrders,
        shipments: shipping.shipmentRepository,
        aliases: orderRefAliases,
        payments: payments.intents,
        refundRecords: orders.refundRepository,
        refundRequests: orders.refundRequestRepository,
        returns: returns.repository,
        release: inventory.releaseOrderUnits,
        hold: inventory.holdOrderUnits,
        warehouses: inventory.warehouseRepository,
        lockOrder,
        idGenerator: deps.idGenerator,
        clock: deps.clock,
      }),
      orders: orders.orderRepository,
      stored: orders.editRepository,
      merchandise: async (line, tenantId) => {
        const admin = { publicReads: { products: catalog.products } };
        const found = await resolveMerchandise(admin, line, tenantId);
        return found.status === "ok" ? found : { refusal: merchandiseUnresolvedResponse(found) };
      },
      products: catalog.products,
      // The shop's own tax settings, whatever Checkout was wired with offline.
      taxes:
        deps.taxCalculation ?? new CheckoutTaxCalculationAdapter(catalog.products, finance.taxes),
      staff: staffDirectory,
      mail: new OrderEditedNotificationAdapter(notifications.notifier),
      tenantUnitOfWork: inventory.tenantUnitOfWork,
      guard,
      idGenerator: deps.idGenerator,
    }),
    draftOrders: new DraftOrdersAdminController({ orders: orders.orders, guard }),
    customers: new CustomersAdminController({ customers: identity.customers, guard }),
    customerSegments: new CustomerSegmentsAdminController({
      segments: identity.customerSegments,
      query:
        deps.customerSegmentQuery ??
        (deps.prisma === undefined
          ? new UnavailableCustomerSegmentQuery()
          : new PrismaCustomerSegmentQuery({ prisma: deps.prisma })),
      // A closure, not the controller: the multi-tenant boot check walks the graph for construction-time
      // tenant ids and exempts only the root `tenancy` (ADR-0014 8f).
      tenancy: {
        getStoreRegion: (principal, tenantId) => tenancyAdmin.getStoreRegion(principal, tenantId),
      },
      guard,
      clock: deps.clock,
    }),
    staff: new StaffAdminController({
      security: security.security,
      // Closures, not the tenancy controller: the multi-tenant boot check walks the composed graph for
      // construction-time tenant ids and exempts only the root `tenancy` (ADR-0014 8f).
      directory: {
        find: async (email) => {
          const entry = await tenancy.tenancy.findStaffDirectoryEntry(email);
          return entry === null
            ? null
            : { shopId: entry.shopId, ownerExternalId: entry.ownerExternalId };
        },
        reserve: (input) => tenancy.tenancy.reserveStaffEmail(input),
        release: (input) => tenancy.tenancy.releaseStaffEmail(input),
      },
      ...(deps.staffInviteEmailSender === undefined
        ? {}
        : { staffInviteEmailSender: deps.staffInviteEmailSender }),
      ...(deps.adminPublicUrl === undefined ? {} : { adminPublicUrl: deps.adminPublicUrl }),
      guard,
      clock: deps.clock,
      liveAccess: liveAccessControl,
      codeStepAvailable,
      twoStepRequired,
    }),
    liveAccessControl,
    customer360: new Customer360AdminController({
      customer360: customer360.customer360,
      guard,
    }),
    access: new AccessAdminController({ access: identity.access, guard }),
    automation: new AutomationAdminController({ automation: automation.automation, guard }),
    analytics: new AnalyticsAdminController({ analytics: analytics.console, guard }),
    pricing: new PricingAdminController({
      prices: pricing.prices,
      priceLists: pricing.priceLists,
      registry: pricing.registry,
      guard,
    }),
    finance: new FinanceAdminController({ finance: finance.finance, guard }),
    taxes: new TaxSettingsAdminController({ taxes: finance.taxes, guard }),
    cart: new CartAdminController({ cart: cart.cart, guard }),
    checkout: new CheckoutAdminController({ checkout: checkout.checkout, guard }),
    payments: new PaymentsAdminController({ payments: payments.payments, guard }),
    fulfillment: new FulfillmentAdminController({
      fulfillment: fulfillment.fulfillment,
      guard,
    }),
    shipping: new ShippingAdminController({ shipping: shipping.shipping, guard }),
    shippingZones: new ShippingZonesAdminController({ zones: shipping.zones, guard }),
    carrierSettings: new CarrierSettingsAdminController({ shipping: shipping.shipping, guard }),
    carrierShipping: new CarrierShippingAdminController({
      guard,
      orders: carrierOrders,
      rawFulfillment: fulfillment.fulfillment,
      fulfillment: carrierFulfillment,
      shipping: shipping.shipping,
      shipper: carrierShipper,
    }),
    returns: new ReturnsAdminController({ returns: returns.returns, guard }),
    reviews: new ReviewsAdminController({ reviews: reviews.reviews, guard }),
    search: new SearchAdminController({ search: search.search, guard }),
    securityIdentity: new SecurityIdentityAdminController({
      security: security.security,
      guard,
    }),
    securitySessions: new SecuritySessionsAdminController({
      security: security.security,
      guard,
    }),
    securityAuthorization: new SecurityAuthorizationAdminController({
      security: security.security,
      guard,
    }),
    securitySecrets: new SecuritySecretsAdminController({
      security: security.security,
      guard,
    }),
    securityOperations: new SecurityOperationsAdminController({
      security: security.security,
      guard,
    }),
    securityAiGovernance: new SecurityAiGovernanceAdminController({
      security: security.security,
      guard,
    }),
    notifications: new NotificationsAdminController({
      notifications: notifications.notifications,
      guard,
    }),
    draftInvoiceNotifications: new DraftInvoiceNotificationAdapter(
      notifications.notifier,
      deps.storefrontPublicUrl,
    ),
    notificationSettings: new NotificationSettingsAdminController({
      settings: notifications.settings,
      guard,
      actorEmail: (tenantId, principalExternalId) =>
        staffAuth.ownEmail(tenantId, principalExternalId),
    }),
    emailConnection: new EmailConnectionAdminController({
      emailConnection: notifications.emailConnection,
      guard,
      actorEmail: (tenantId, principalExternalId) =>
        staffAuth.ownEmail(tenantId, principalExternalId),
    }),
    content: new ContentAdminController({ content: content.content, guard }),
    coupons: new CouponsAdminController({ coupons: coupons.coupons, guard }),
    experimentation: new ExperimentationAdminController({
      experimentation: experimentation.experimentation,
      guard,
    }),
    featureFlags: new FeatureFlagsAdminController({
      featureFlags: featureFlags.featureFlags,
      guard,
    }),
    featureRegistry: new FeatureRegistryAdminController({
      featureRegistry: featureRegistry.featureRegistry,
      guard,
    }),
    promotions: new PromotionsAdminController({ promotions: promotions.promotions, guard }),
    discounts: new DiscountsAdminController({
      promotions: promotions.promotions,
      coupons: coupons.coupons,
      guard,
      clock: deps.clock,
    }),
    recommendations: new RecommendationsAdminController({
      recommendations: recommendations.recommendations,
      guard,
    }),
    reporting: new ReportingAdminController({ reporting: reporting.reporting, guard }),
    localization: new LocalizationAdminController({
      localization: localization.localization,
      guard,
    }),
    loyalty: new LoyaltyAdminController({ loyalty: loyalty.loyalty, guard }),
    seo: new SeoAdminController({ seo: seo.seo, guard }),
    components: new ComponentsAdminController({ components: components.components, guard }),
    theme: new ThemeAdminController({ theme: theme.theme, guard }),
    experience: new ExperienceAdminController({ experience: experience.experience, guard }),
    pages: new PagesAdminController({ pages: pages.pages, guard }),
    onlineStore: new OnlineStoreAdminController({ onlineStore: onlineStore.controller, guard }),
    mediaLibrary: new MediaLibraryAdminController({
      mediaLibrary: mediaLibrary.mediaLibrary,
      guard,
    }),
    mediaImages: mediaLibrary.images,
    tenancy: tenancyAdmin,
    platformMerchant360: new PlatformMerchant360AdminController({
      guard,
      ports: buildPlatformMerchant360Ports({
        tenancy: tenancy.tenancy,
        facts: platformMerchantFacts,
        logger: adminLogger,
      }),
    }),
    storeCurrency: new StoreCurrencyRelabelAdapter(catalog.products),
    tenantAvailability: tenancy.tenantAvailability,
    shopDomains: async (tenantId) => {
      const response = await tenancy.tenancy.listShopDomains({ shopId: tenantId });
      return response.status === 200
        ? (response.body as { readonly items: readonly ShopDomainLike[] }).items
        : [];
    },
    tenantProvisioner,
    licensing: new LicensingAdminController({ licensing: licensing.licensing, guard }),
    platformScope: (requestTenantId: string): string => deps.platformTenantId ?? requestTenantId,
    merchantOnboarding,
    findStoreForEmail: async (email) => {
      const entry = await tenancy.tenancy.findStaffDirectoryEntry(email.trim().toLowerCase());
      return entry === null ? null : { shopId: entry.shopId, status: entry.status };
    },
    wishlist: new WishlistAdminController({ wishlist: wishlist.wishlist, guard }),
    leads: new LeadsAdminController({ leads: leads.controller, guard }),
    adPlatforms: new AdPlatformsAdminController({ connections: adPlatforms.controller, guard }),
    customerAuth: new CustomerAuthAdminController({
      security: security.security,
      customers: identity.customers,
      credentials: customerCredentials,
      guard: customerGuard,
      idGenerator: deps.idGenerator,
      sessionTtlSeconds: CUSTOMER_SESSION_TTL_SECONDS,
      signupEmail,
      signupCompletionUrlBase,
    }),
    staffAuth,
    securityWiring: security,
    drainOutbox: async () => {
      let total = 0;
      for (const context of contexts) {
        total += await context.drainOutbox();
      }
      return total;
    },
    get deliveredEventTypes(): readonly string[] {
      return contexts.flatMap((context) => [...context.deliveredEventTypes]);
    },
    publicReads: {
      stockValidation: checkoutDeps.inventoryValidation,
      activeWarehouseIds: async (tenantId) =>
        new Set(
          (await inventory.warehouseRepository.list({ first: 100 }, tenantId)).items
            .filter((warehouse) => warehouse.active)
            .map((warehouse) => warehouse.id.value),
        ),
      products: catalog.products,
      categories: catalog.categories,
      collections: catalog.collections,
      prices: pricing.prices,
      inventory: inventory.inventory,
      cart: cart.cart,
      checkout: checkout.checkout,
      shippableCountries: (tenantId) => shipping.zones.shippableCountries({ tenantId }),
      orderNumberOf: async (tenantId, orderId) => {
        const response = await orders.orders.getOrder({ tenantId, orderId });
        if (response.status !== 200) return null;
        const number = (response.body as { orderNumber?: { value?: unknown } }).orderNumber?.value;
        return typeof number === "string" ? number : null;
      },
      reviews: reviews.reviews,
      security: security.security,
      customers: identity.customers,
      wishlist: wishlist.wishlist,
      loyalty: loyalty.loyalty,
      onlineStore: onlineStore.publicReads,
      leads: leads.controller,
      // A closure, not the controller: `save` (a write) is not reachable through this key.
      adPlatforms: {
        publicView: (tenantId) => adPlatforms.controller.publicView({ tenantId }),
      },
      pages: {
        byHandle: (tenantId, handle) =>
          pages.pages.publishedPageByPath({ routePath: `/pages/${handle}`, tenantId }),
        list: (tenantId) => pages.pages.listPublishedPages({ tenantId }),
      },
      // Closures, not the controller: nothing else of Orders is reachable through this key.
      draftOrders: {
        getDraftOrder: (input) => orders.orders.getDraftOrder(input),
        setDraftCheckout: (input) => orders.orders.setDraftCheckout(input),
        completeDraftFromCheckout: (input) => orders.orders.completeDraftFromCheckout(input),
      },
    },
    carrierWebhooks: {
      verify: (input) => shipping.shipping.verifyCarrierWebhook(input),
      record: (input) => shipping.shipping.recordWebhook(input),
      mirrorFulfillment: (input) => fulfillment.fulfillment.mirrorShipmentStatus(input),
      logger: adminLogger,
    },
    paymentsWebhook: {
      recordWebhook: (input) => payments.payments.recordWebhook(input),
      verifyWebhook: (input) => payments.payments.verifyWebhook(input),
    },
    paymentProviders: payments.providers,
    storefrontDnsTarget: {
      cname: deps.storefrontDnsTarget?.cname ?? null,
      ipv4: [...(deps.storefrontDnsTarget?.ipv4 ?? [])],
    },
  };
}

/**
 * PA-1: the Merchant 360's ports over the RAW tenancy controller (the route's own guard has already
 * authorised). Every port is a closure, so the tenant-mode guard's graph walk finds nothing under it.
 */
function buildPlatformMerchant360Ports(input: {
  readonly tenancy: Pick<TenancyController, "getMerchantProfile" | "listShopDomains">;
  readonly facts: PlatformMerchantFactsPort;
  readonly logger: Pick<Logger, "error">;
}): PlatformMerchant360Ports {
  return {
    findMerchant: async (merchantId) => {
      const response = await input.tenancy.getMerchantProfile({ merchantId });
      if (response.status === 404) return null;
      expectSuccess(response, "getMerchantProfile");
      return response.body as PlatformMerchantRow;
    },
    listDomains: async (merchantId) => {
      const response = await input.tenancy.listShopDomains({ shopId: merchantId });
      expectSuccess(response, "listShopDomains");
      return (response.body as { readonly items: readonly ShopDomainView[] }).items;
    },
    readStoreFacts: (merchantId) => input.facts.read(merchantId),
    logger: input.logger,
  };
}

interface MerchantOnboardingWiring {
  readonly deps: AdminWiringDeps;
  readonly tenancy: TenancyController;
  readonly licensing: LicensingController;
  readonly security: Pick<WiredSecurity, "identityDirectory" | "passwordRegistrar">;
  readonly tenantProvisioner: TenantProvisioner;
  readonly staffAuth: StaffAuthAdminController;
}

const expectSuccess = (response: { status: number; body: unknown }, step: string): void => {
  if (response.status >= 300) {
    throw new Error(`merchant signup step "${step}" failed with status ${response.status}`);
  }
};

/**
 * Project 1: the sign-up orchestrator over the RAW Tenancy/Licensing controllers (not the guarded
 * admin ones — there is no principal yet). Every port is a closure, so the only plain fields the
 * tenant-mode guard can see under `merchantOnboarding` are config strings and the logger.
 * Billing rows live in the platform scope (`deps.platformTenantId`); the new tenant is the `tenantRef`.
 */
function buildMerchantOnboarding(wiring: MerchantOnboardingWiring): MerchantOnboarding {
  const { deps, tenancy, licensing, security, tenantProvisioner, staffAuth } = wiring;
  const platformScope = (): string => {
    const scope = deps.platformTenantId;
    if (scope === undefined || scope === "") {
      throw new Error("merchant signup needs the platform tenant (TENANT_MODE=multi)");
    }
    return scope;
  };
  return new MerchantOnboarding({
    platformTenantId: deps.platformTenantId,
    defaultPlanKey: deps.defaultPlanKey,
    platformStoreDomain: deps.platformStoreDomain,
    // The same condition staff login needs to issue a token over durable credentials (Plan 1B):
    // an issuer, and the hashed store `staffAuth` is wired with (an in-memory provider forgets
    // every password on restart).
    nativeSignInAvailable:
      deps.staffTokenIssuer !== undefined &&
      deps.passwordAuthProvider instanceof HashedPasswordAuthProvider,
    logger: adminLogger,
    findEntry: (email) => tenancy.findStaffDirectoryEntry(email),
    recordPending: async (entry) => {
      const recorded = await tenancy.recordPendingOwner(entry);
      if (recorded.ok) return true;
      if (recorded.error instanceof ConflictError) return false;
      throw recorded.error;
    },
    activateEntry: async (email) => {
      const activated = await tenancy.activateDirectoryEntry(email);
      if (!activated.ok) throw activated.error;
    },
    resolveDefaultPlan: async (planKey) => {
      const resolved = await licensing.resolveDefaultPlanVersion({ planKey });
      if (resolved.status === 404) return null;
      expectSuccess(resolved, "resolveDefaultPlanVersion");
      return (resolved.body as { planVersionRef: string }).planVersionRef;
    },
    slugTaken: (slug) => tenancy.slugTaken(slug),
    createTenant: async ({ slug, name }) => {
      const created = await tenancy.createTenant({ slug, name, isolationTier: "pooled" });
      if (created.status === 409) return null;
      expectSuccess(created, "createTenant");
      return (created.body as { id: string }).id;
    },
    provision: async (tenantId, ownerExternalId) => {
      // The owner principal's subject must be known to the identity directory before it is registered.
      security.identityDirectory.register(ownerExternalId);
      return (await tenantProvisioner.provision(tenantId, { ownerExternalId })).complete;
    },
    setOwnerPassword: async (tenantId, email, password, ownerExternalId) => {
      security.identityDirectory.register(ownerExternalId);
      await security.passwordRegistrar.setPassword({
        tenantId,
        identifier: staffIdentifier(email),
        password,
        principalExternalId: ownerExternalId,
      });
    },
    settleSiteType: async (tenantId, siteType) => {
      const r = await tenancy.settleSignupSiteType(tenantId, siteType);
      expectSuccess(r, "settleSignupSiteType");
      return (r.body as { siteType: SiteType }).siteType;
    },
    saveStoreSettings: async (tenantId, input) => {
      expectSuccess(await tenancy.updateStoreSettings(tenantId, input), "updateStoreSettings");
    },
    startTrial: async (tenantRef, planVersionRef) => {
      const tenantId = platformScope();
      const created = await licensing.createSubscription({ tenantRef, planVersionRef, tenantId });
      let subscriptionId: string;
      if (created.status === 409) {
        // An earlier attempt created it: activate it unless that attempt got that far too.
        const found = await licensing.findMerchantSubscription({ tenantRef, tenantId });
        expectSuccess(found, "findMerchantSubscription");
        const existing = found.body as { id: string; status: string };
        if (existing.status !== "trial") return;
        subscriptionId = existing.id;
      } else {
        expectSuccess(created, "createSubscription");
        subscriptionId = (created.body as { id: string }).id;
      }
      expectSuccess(
        await licensing.activateSubscription({ subscriptionId, tenantId }),
        "activateSubscription",
      );
    },
    signIn: (tenantId, email, password) => staffAuth.login({ tenantId, email, password }),
  });
}
