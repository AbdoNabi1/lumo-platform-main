import { getPlatformApi, type ApiResult } from "@/lib/api/client";
import { isMerchantStatus, type MerchantStatus } from "@/lib/platform/merchant-status";

/**
 * Typed reads of the two platform list routes (`GET /api/v1/platform/overview` and
 * `GET /api/v1/platform/merchants`). The shapes are copied by hand from the runtime's
 * `services/tenancy/src/application/merchant-directory.ts` (no shared package in PA-1, OD-12);
 * `route-contract.test.ts` pins that both paths exist in the real route table.
 *
 * Server-only: this module reaches `next/headers` through the client. A `"use client"` file may
 * `import type` from here, never value-import.
 */

/** One merchant as the platform staff sees it. Timestamps are ISO-8601 UTC. */
export interface PlatformMerchantRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: MerchantStatus;
  readonly createdAt: string;
  /** The earliest staff account of the shop; `null` when it has none. */
  readonly ownerEmail: string | null;
}

export interface PlatformMerchantPage {
  /** Newest first. */
  readonly items: readonly PlatformMerchantRow[];
  readonly pageInfo: {
    readonly hasNextPage: boolean;
    /** Opaque; pass back as `after`. `null` when `items` is empty. */
    readonly endCursor: string | null;
  };
  /** Merchants matching `q` + `status` over ALL pages. */
  readonly total: number;
}

export interface PlatformOverview {
  readonly total: number;
  readonly byStatus: {
    readonly active: number;
    readonly suspended: number;
    readonly cancelled: number;
  };
  /** Up to five, newest first. */
  readonly newest: readonly PlatformMerchantRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function isPlatformMerchantRow(value: unknown): value is PlatformMerchantRow {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["slug"] === "string" &&
    typeof value["name"] === "string" &&
    isMerchantStatus(value["status"]) &&
    typeof value["createdAt"] === "string" &&
    (value["ownerEmail"] === null || typeof value["ownerEmail"] === "string")
  );
}

export function isPlatformOverview(value: unknown): value is PlatformOverview {
  if (!isRecord(value) || !isCount(value["total"])) return false;
  const byStatus = value["byStatus"];
  const newest = value["newest"];
  return (
    isRecord(byStatus) &&
    isCount(byStatus["active"]) &&
    isCount(byStatus["suspended"]) &&
    isCount(byStatus["cancelled"]) &&
    Array.isArray(newest) &&
    newest.every(isPlatformMerchantRow)
  );
}

export function isPlatformMerchantPage(value: unknown): value is PlatformMerchantPage {
  if (!isRecord(value) || !isCount(value["total"])) return false;
  const pageInfo = value["pageInfo"];
  const items = value["items"];
  return (
    isRecord(pageInfo) &&
    typeof pageInfo["hasNextPage"] === "boolean" &&
    (pageInfo["endCursor"] === null || typeof pageInfo["endCursor"] === "string") &&
    Array.isArray(items) &&
    items.every(isPlatformMerchantRow)
  );
}

/** Why a fact has no value (`apps/admin/src/application/platform/merchant-facts.ts`, C3.1). */
export const FACT_REASONS = ["not_configured", "read_failed", "not_tracked"] as const;
export type FactReason = (typeof FACT_REASONS)[number];

/** A figure that is really read, or explicitly unavailable. Never rendered as 0, false or blank. */
export type Fact<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "unavailable"; readonly reason: FactReason };

export type PlatformSiteType = "store" | "lead_site";

/** The 14 facts of the Merchant 360 (13 store facts + the derived `customDomainVerified`). */
export interface PlatformMerchantFacts {
  readonly siteType: Fact<PlatformSiteType>;
  readonly currency: Fact<string>;
  readonly timezone: Fact<string>;
  readonly staffCount: Fact<number>;
  /** `ok` + `null` = no sign-in record found (not "never signed in"). */
  readonly lastStaffSignInAt: Fact<string | null>;
  readonly ordersPlaced: Fact<number>;
  /** `ok` + `null` = no orders yet. */
  readonly lastOrderAt: Fact<string | null>;
  readonly productCount: Fact<number>;
  readonly customerCount: Fact<number>;
  readonly enabledPaymentMethods: Fact<readonly string[]>;
  readonly enabledCarriers: Fact<readonly string[]>;
  readonly themePublished: Fact<boolean>;
  readonly shippingZoneCount: Fact<number>;
  readonly customDomainVerified: Fact<boolean>;
}

export interface PlatformMerchantProfile {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly status: MerchantStatus;
  readonly createdAt: string;
}

export interface PlatformMerchantDomain {
  readonly host: string;
  readonly primary: boolean;
  readonly verified: boolean;
  readonly kind: "platform" | "custom";
}

export const SETUP_STEP_IDS = [
  "product",
  "shipping",
  "payments",
  "theme",
  "domain",
  "order",
] as const;
export type SetupStepId = (typeof SETUP_STEP_IDS)[number];
export type SetupStepState = "done" | "not_done" | "unknown";

export interface PlatformSetupStep {
  readonly id: SetupStepId;
  readonly state: SetupStepState;
  /** Why the step is `unknown`; `null` for `done` / `not_done`. */
  readonly reason: FactReason | null;
}

export interface PlatformSetupProgress {
  /** `null` when the site type could not be read (then `steps` is empty). */
  readonly siteType: PlatformSiteType | null;
  readonly steps: readonly PlatformSetupStep[];
  readonly done: number;
  /** Steps that are `done` or `not_done`; `unknown` steps are not counted. */
  readonly total: number;
}

/**
 * `GET /api/v1/platform/merchants/:merchantId` — copied by hand from the runtime's
 * `apps/admin/src/application/platform/merchant-360.ts` (no shared package in PA-1, OD-12).
 */
export interface PlatformMerchant360 {
  readonly profile: PlatformMerchantProfile;
  /** The earliest staff account (account holder); `null` when the shop has none. */
  readonly owner: { readonly email: string } | null;
  readonly domains: Fact<readonly PlatformMerchantDomain[]>;
  readonly facts: PlatformMerchantFacts;
  readonly setup: PlatformSetupProgress;
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(isString);
}

function isSiteType(value: unknown): value is PlatformSiteType {
  return value === "store" || value === "lead_site";
}

function isFactReason(value: unknown): value is FactReason {
  return typeof value === "string" && (FACT_REASONS as readonly string[]).includes(value);
}

/** `ok` with a value of the right type, or `unavailable` with one of the three known reasons. */
function isFactOf(isValue: (value: unknown) => boolean): (value: unknown) => boolean {
  return (fact) => {
    if (!isRecord(fact)) return false;
    if (fact["status"] === "ok") return "value" in fact && isValue(fact["value"]);
    if (fact["status"] === "unavailable") return isFactReason(fact["reason"]);
    return false;
  };
}

/** One validator per fact key: a payload missing any key is refused (never half-rendered). */
const FACT_VALIDATORS: Readonly<Record<keyof PlatformMerchantFacts, (value: unknown) => boolean>> =
  {
    siteType: isFactOf(isSiteType),
    currency: isFactOf(isString),
    timezone: isFactOf(isString),
    staffCount: isFactOf(isCount),
    lastStaffSignInAt: isFactOf(isNullableString),
    ordersPlaced: isFactOf(isCount),
    lastOrderAt: isFactOf(isNullableString),
    productCount: isFactOf(isCount),
    customerCount: isFactOf(isCount),
    enabledPaymentMethods: isFactOf(isStringArray),
    enabledCarriers: isFactOf(isStringArray),
    themePublished: isFactOf(isBoolean),
    shippingZoneCount: isFactOf(isCount),
    customDomainVerified: isFactOf(isBoolean),
  };

function isFacts(value: unknown): value is PlatformMerchantFacts {
  return (
    isRecord(value) &&
    Object.entries(FACT_VALIDATORS).every(([key, isValid]) => isValid(value[key]))
  );
}

function isDomain(value: unknown): value is PlatformMerchantDomain {
  return (
    isRecord(value) &&
    typeof value["host"] === "string" &&
    typeof value["primary"] === "boolean" &&
    typeof value["verified"] === "boolean" &&
    (value["kind"] === "platform" || value["kind"] === "custom")
  );
}

function isSetupStep(value: unknown): value is PlatformSetupStep {
  return (
    isRecord(value) &&
    (SETUP_STEP_IDS as readonly unknown[]).includes(value["id"]) &&
    (value["state"] === "done" || value["state"] === "not_done" || value["state"] === "unknown") &&
    (value["reason"] === null || isFactReason(value["reason"]))
  );
}

function isSetup(value: unknown): value is PlatformSetupProgress {
  return (
    isRecord(value) &&
    (value["siteType"] === null || isSiteType(value["siteType"])) &&
    isCount(value["done"]) &&
    isCount(value["total"]) &&
    Array.isArray(value["steps"]) &&
    value["steps"].every(isSetupStep)
  );
}

export function isPlatformMerchant360(value: unknown): value is PlatformMerchant360 {
  if (!isRecord(value)) return false;
  const { profile, owner } = value;
  return (
    isRecord(profile) &&
    isString(profile["id"]) &&
    isString(profile["slug"]) &&
    isString(profile["name"]) &&
    isMerchantStatus(profile["status"]) &&
    isString(profile["createdAt"]) &&
    (owner === null || (isRecord(owner) && isString(owner["email"]))) &&
    isFactOf((domains) => Array.isArray(domains) && domains.every(isDomain))(value["domains"]) &&
    isFacts(value["facts"]) &&
    isSetup(value["setup"])
  );
}

export interface ListMerchantsParams {
  readonly q?: string;
  readonly status?: MerchantStatus;
  /** The opaque `endCursor` of the previous page. */
  readonly after?: string;
  /** 1..100; the runtime defaults to 25 when omitted. */
  readonly limit?: number;
}

/** `GET /api/v1/platform/merchants` with only the parameters that carry a value (`q` trimmed). */
function merchantsPath(params: ListMerchantsParams): string {
  const query = new URLSearchParams();
  const q = params.q?.trim();
  if (q !== undefined && q !== "") query.set("q", q);
  if (params.status !== undefined) query.set("status", params.status);
  if (params.after !== undefined && params.after !== "") query.set("after", params.after);
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  const queryString = query.toString();
  return `/api/v1/platform/merchants${queryString === "" ? "" : `?${queryString}`}`;
}

/** Merchant counts by status and the newest five merchants. */
export function getOverview(): Promise<ApiResult<PlatformOverview>> {
  return getPlatformApi("/api/v1/platform/overview", isPlatformOverview);
}

/** The route runs ~15 reads, so it gets 15 s instead of the client's 8 s default (C6.8). */
const MERCHANT_360_TIMEOUT_MS = 15_000;

/**
 * One merchant's profile, account holder, domains, store facts and setup progress. The id is
 * encoded: it comes from the address bar, and a `/` or `?` in it must not change the path.
 */
export function getMerchant360(merchantId: string): Promise<ApiResult<PlatformMerchant360>> {
  return getPlatformApi(
    `/api/v1/platform/merchants/${encodeURIComponent(merchantId)}`,
    isPlatformMerchant360,
    { timeoutMs: MERCHANT_360_TIMEOUT_MS },
  );
}

/** One page of merchants, newest first. `params` defaults so the zero-argument call is the first page. */
export function listMerchants(
  params: ListMerchantsParams = {},
): Promise<ApiResult<PlatformMerchantPage>> {
  return getPlatformApi(merchantsPath(params), isPlatformMerchantPage);
}
