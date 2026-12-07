/**
 * PA-1 — the typed facts of the platform admin's Merchant 360 (contract C3). This file has no
 * imports and no runtime dependency: the SQL module (`PlatformMerchantFactsQuery`), the 360
 * assembler and the UI all share these shapes.
 */

/** Why a fact has no value. Exactly these three in PA-1. */
export type FactUnavailableReason =
  | "not_configured" // the data does not exist for this merchant in a way we can state (no settings row where "no row" does not mean a default we know)
  | "read_failed" //    the read threw or answered something inconsistent; the error was logged with the merchant id
  | "not_tracked"; //   the platform does not record this at all (never produced by a SQL read; produced by code, e.g. the theme setup step)

/** A figure that is either really read or explicitly unavailable. NEVER render `unavailable` as 0 / false / empty. */
export type Fact<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "unavailable"; readonly reason: FactUnavailableReason };

export type SiteType = "store" | "lead_site"; // = services/tenancy StoreSettings site_type CHECK (store | lead_site)

/** Everything the SQL module can read for ONE merchant, all under the merchant's own tenant scope. */
export interface StoreFacts {
  /** tenancy.store_settings.site_type */
  readonly siteType: Fact<SiteType>;
  /** tenancy.store_settings.currency — ISO-4217, 3 upper-case letters as stored */
  readonly currency: Fact<string>;
  /** tenancy.store_settings.timezone — IANA name as stored */
  readonly timezone: Fact<string>;
  /** staff with a sign-in credential and an active staff role, not deactivated; excludes pending invitations */
  readonly staffCount: Fact<number>;
  /** newest security.sessions.established_at of any staff principal; ISO-8601 UTC; null = no session row found */
  readonly lastStaffSignInAt: Fact<string | null>;
  /** orders ever numbered for the shop (includes cancelled), from the order-number counter */
  readonly ordersPlaced: Fact<number>;
  /** created_at of the order with the highest order number; ISO-8601 UTC; null = no orders */
  readonly lastOrderAt: Fact<string | null>;
  /** catalog.products not soft-deleted (any publish state) */
  readonly productCount: Fact<number>;
  /** identity.customers not soft-deleted (guests included) */
  readonly customerCount: Fact<number>;
  /** payments.merchant_payment_settings.enabled_methods — ENABLED, not verified/working */
  readonly enabledPaymentMethods: Fact<readonly string[]>;
  /** shipping.merchant_carrier_settings.enabled_carriers — ENABLED, not verified/working */
  readonly enabledCarriers: Fact<readonly string[]>;
  /** online_store.storefront_themes.published IS NOT NULL */
  readonly themePublished: Fact<boolean>;
  /** shipping.shipping_zones rows */
  readonly shippingZoneCount: Fact<number>;
}

/** `StoreFacts` + the one fact that lives in the PLATFORM scope (tenancy.shop_domains), so it is derived by the assembler (C5), never by the SQL module. */
export interface MerchantFacts extends StoreFacts {
  /** true iff any domain with kind "custom" has status "verified" (the admin-web rule, setup-guide-section.tsx:~50) */
  readonly customDomainVerified: Fact<boolean>;
}

export const FACT_KEYS = [
  "siteType",
  "currency",
  "timezone",
  "staffCount",
  "lastStaffSignInAt",
  "ordersPlaced",
  "lastOrderAt",
  "productCount",
  "customerCount",
  "enabledPaymentMethods",
  "enabledCarriers",
  "themePublished",
  "shippingZoneCount",
] as const satisfies readonly (keyof StoreFacts)[]; // 13 keys; the test asserts it equals Object.keys of a read result

/** The port the 360 assembler depends on (implemented by PlatformMerchantFactsQuery, C4; faked in e2e). */
export interface PlatformMerchantFactsPort {
  /** Rejects with `ValidationError` (no SQL run) when `merchantId` is not a tenant UUID. Otherwise resolves; a failing fact is `unavailable/read_failed`, never a rejection. */
  read(merchantId: string): Promise<StoreFacts>;
}

export const ok = <T>(value: T): Fact<T> => ({ status: "ok", value });
export const unavailable = (reason: FactUnavailableReason): Fact<never> => ({
  status: "unavailable",
  reason,
});

/** `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i` — tenancy.tenants.id is a uuid column; every merchant id has this shape. */
export const MERCHANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isMerchantId(value: string): boolean {
  return MERCHANT_ID_PATTERN.test(value);
}
