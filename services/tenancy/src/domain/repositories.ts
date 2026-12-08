import type { CursorPage, Paginated } from "@platform/types";
import type { ShopDomain } from "./shop-domain";
import type { StaffDirectoryEntry } from "./staff-directory";
import type { SiteType, StoreSettings } from "./store-settings";
import type { Tenant, TenantStatus } from "./tenant";
import type { Workspace } from "./workspace";

/** A merchant row as platform staff reads it: the aggregate plus the column it does not carry. */
export interface MerchantRecord {
  readonly tenant: Tenant;
  readonly createdAt: Date;
}

export interface MerchantCursor {
  readonly createdAt: Date;
  readonly id: string; // UUID, lower-case
}

export interface MerchantSearchQuery {
  /** Already trimmed + NFC-normalised, non-empty; matched case-insensitively as a substring of `name` OR `slug`. */
  readonly text?: string;
  readonly status?: TenantStatus;
  /** Restrict to exactly these tenant ids (the owner-email path). An empty array matches nothing. */
  readonly ids?: readonly string[];
  /** Keyset: only rows strictly older than this (createdAt DESC, id DESC). */
  readonly after?: MerchantCursor;
  /** 1..100; the repository fetches `limit + 1` rows to compute `hasNextPage`. */
  readonly limit: number;
}

export interface MerchantSearchResult {
  readonly items: readonly MerchantRecord[]; // at most `limit`
  readonly hasNextPage: boolean;
  /** Count of rows matching text/status/ids, ignoring `after` and `limit`. */
  readonly total: number;
}

export type TenantStatusCounts = Readonly<Record<TenantStatus, number>>;

export interface TenantRepository {
  save(tenant: Tenant, tx?: unknown): Promise<void>;
  findById(id: string, tx?: unknown): Promise<Tenant | null>;
  findBySlug(slug: string, tx?: unknown): Promise<Tenant | null>;
  list(page: CursorPage, tx?: unknown): Promise<Paginated<Tenant>>;
  /** Platform search: newest first (`createdAt` DESC, `id` DESC), keyset-paged, `total` ignores the cursor. */
  search(query: MerchantSearchQuery, tx?: unknown): Promise<MerchantSearchResult>;
  /** One merchant with its `createdAt`; `id` must be a UUID (callers refuse anything else first). */
  findRecord(id: string, tx?: unknown): Promise<MerchantRecord | null>;
  countByStatus(tx?: unknown): Promise<TenantStatusCounts>;
}

export interface WorkspaceRepository {
  save(workspace: Workspace, tx?: unknown): Promise<void>;
  findById(id: string, tx?: unknown): Promise<Workspace | null>;
  findByTenantRefAndName(tenantRef: string, name: string, tx?: unknown): Promise<Workspace | null>;
  /**
   * The tenant's current/primary workspace — no `tenantRef` argument needed: every repository
   * instance is already scoped to one tenant (ADR-0008; `PrismaWorkspaceRepository` filters every
   * query by its own `tenantId`, `InMemoryWorkspaceRepository` is one instance per `wireTenancy()`
   * call). Prefers an active `"production"` workspace; falls back to the most-recently-updated
   * active workspace of any env when no production workspace exists yet.
   */
  findCurrent(tx?: unknown): Promise<Workspace | null>;
  list(page: CursorPage, tx?: unknown): Promise<Paginated<Workspace>>;
}

export interface ShopDomainRepository {
  save(domain: ShopDomain, tx?: unknown): Promise<void>;
  findById(id: string, tx?: unknown): Promise<ShopDomain | null>;
  /** `hostname` is already normalised (`Hostname.value`). Unique across the whole platform. */
  findByHostname(hostname: string, tx?: unknown): Promise<ShopDomain | null>;
  listByShop(shopRef: string, tx?: unknown): Promise<readonly ShopDomain[]>;
}

/**
 * One row per shop. Unlike the other Tenancy repositories the tenant is a per-call argument: a
 * merchant reads and writes their own row whichever tenant the deployment was composed for.
 */
export interface StoreSettingsRepository {
  /** `null` until the merchant has saved once; callers fall back to {@link StoreSettings.defaults}. */
  get(tenantId: string, tx?: unknown): Promise<StoreSettings | null>;
  /** Writes the settings columns only; neither site-type column is ever part of a save. */
  save(tenantId: string, settings: StoreSettings, tx?: unknown): Promise<void>;
  /** Read-modify-write in one tenant-scoped transaction; `change` gets the row or defaults; returns the row as persisted. */
  modify(
    tenantId: string,
    change: (current: StoreSettings) => StoreSettings,
  ): Promise<StoreSettings>;
  /** The only writer of the site type. Sets it (with settled time `at`) unless already settled; returns the persisted type. */
  settleSignupSiteType(tenantId: string, requested: SiteType, at: Date): Promise<SiteType>;
}

/** Which store a staff email signs in to. Keyed by the normalised email (one store per email). */
export interface StaffDirectoryRepository {
  /** `email` is already normalised (`normaliseEmail`). */
  findByEmail(email: string, tx?: unknown): Promise<StaffDirectoryEntry | null>;
  /** Inserts a NEW row. Throws `ConflictError` when the email already has one (race-proof). */
  create(entry: StaffDirectoryEntry, tx?: unknown): Promise<void>;
  /** Updates an EXISTING row (e.g. activation); never creates one. */
  save(entry: StaffDirectoryEntry, tx?: unknown): Promise<void>;
  /**
   * Deletes the row only when email, shop AND owner all match `entry` (a compare-and-delete);
   * returns whether a row was removed.
   */
  delete(entry: StaffDirectoryEntry, tx?: unknown): Promise<boolean>;
  /**
   * Owner email per shop: the earliest row (`created_at` ASC, `email` ASC) of each shop in `shopIds`.
   * Shops without a row are absent from the map; an empty input makes no read at all.
   */
  ownerEmailsOf(shopIds: readonly string[], tx?: unknown): Promise<ReadonlyMap<string, string>>;
}
