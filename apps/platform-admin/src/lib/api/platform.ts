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

/** One page of merchants, newest first. `params` defaults so the zero-argument call is the first page. */
export function listMerchants(
  params: ListMerchantsParams = {},
): Promise<ApiResult<PlatformMerchantPage>> {
  return getPlatformApi(merchantsPath(params), isPlatformMerchantPage);
}
