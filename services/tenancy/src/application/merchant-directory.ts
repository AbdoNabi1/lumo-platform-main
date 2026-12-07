import type { MerchantRecord } from "../domain/repositories";
import type { TenantStatus } from "../domain/tenant";

/** One merchant as the platform staff sees it. Timestamps are ISO-8601 UTC with milliseconds. */
export interface PlatformMerchantRow {
  readonly id: string; // tenancy.tenants.id (the merchant's tenant id)
  readonly slug: string;
  readonly name: string;
  readonly status: TenantStatus; // "active" | "suspended" | "cancelled"
  readonly createdAt: string; // tenancy.tenants.created_at
  readonly ownerEmail: string | null; // earliest staff_directory row of the shop; null when none
}

export interface PlatformMerchantPage {
  readonly items: readonly PlatformMerchantRow[]; // newest first: createdAt DESC, id DESC
  readonly pageInfo: {
    readonly hasNextPage: boolean;
    readonly endCursor: string | null; // opaque; pass back as `after`. null when items is empty.
  };
  /** Merchants matching `q` + `status` over ALL pages (ignores `after`/`limit`). */
  readonly total: number;
}

export interface PlatformOverview {
  readonly total: number; // = active + suspended + cancelled
  readonly byStatus: {
    readonly active: number;
    readonly suspended: number;
    readonly cancelled: number;
  };
  readonly newest: readonly PlatformMerchantRow[]; // up to 5, newest first
}

export function toMerchantRow(
  record: MerchantRecord,
  owners: ReadonlyMap<string, string>,
): PlatformMerchantRow {
  const id = record.tenant.id.toString();
  return {
    id,
    slug: record.tenant.slug.value,
    name: record.tenant.name,
    status: record.tenant.status,
    createdAt: record.createdAt.toISOString(),
    ownerEmail: owners.get(id) ?? null,
  };
}
