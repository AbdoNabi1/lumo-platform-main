import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import { ConflictError } from "@platform/utils";
import type {
  MerchantRecord,
  MerchantSearchQuery,
  MerchantSearchResult,
  ShopDomainRepository,
  StaffDirectoryRepository,
  StoreSettingsRepository,
  TenantRepository,
  TenantStatusCounts,
  WorkspaceRepository,
} from "../domain/repositories";
import type { ShopDomain } from "../domain/shop-domain";
import type { StaffDirectoryEntry } from "../domain/staff-directory";
import { StoreSettings, type SiteType } from "../domain/store-settings";
import type { Tenant } from "../domain/tenant";
import type { Workspace } from "../domain/workspace";

/** Sorting by id is required: the cursor is the id, so unsorted iteration would skip rows. */
function paginate<T extends { readonly id: { toString(): string } }>(
  rows: readonly T[],
  page: CursorPage,
): Paginated<T> {
  const sorted = [...rows].sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
  const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
  const start = after === undefined ? 0 : sorted.findIndex((x) => x.id.toString() > after);
  const limit = normalizePageSize(page.first);
  const window = start < 0 ? [] : sorted.slice(start, start + limit + 1);
  return buildPaginatedPage(window, limit, (x) => x.id.toString());
}

export interface InMemoryTenancyRepositoriesDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
  /** Stamps `createdAt` on the first save of a tenant (the Prisma column default). */
  readonly now?: () => Date;
}

export class InMemoryTenantRepository implements TenantRepository {
  private readonly store = new Map<string, Tenant>();
  private readonly createdAt = new Map<string, Date>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;
  private readonly now: () => Date;

  constructor(deps: InMemoryTenancyRepositoriesDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
    this.now = deps.now ?? (() => new Date());
  }

  async save(tenant: Tenant, tx?: unknown): Promise<void> {
    const id = tenant.id.toString();
    this.store.set(id, tenant);
    if (!this.createdAt.has(id)) this.createdAt.set(id, this.now());
    await this.outbox.write(tenant.pullDomainEvents(), this.context, tx);
  }

  async findById(id: string): Promise<Tenant | null> {
    return this.store.get(id) ?? null;
  }

  async findBySlug(slug: string): Promise<Tenant | null> {
    for (const tenant of this.store.values()) {
      if (tenant.slug.value === slug) return tenant;
    }
    return null;
  }

  async list(page: CursorPage): Promise<Paginated<Tenant>> {
    return paginate([...this.store.values()], page);
  }

  search(query: MerchantSearchQuery): Promise<MerchantSearchResult> {
    const needle = query.text === undefined ? undefined : foldCase(query.text);
    const ids = query.ids === undefined ? undefined : new Set(query.ids);
    const matching = [...this.store.values()]
      .filter((tenant) => query.status === undefined || tenant.status === query.status)
      .filter((tenant) => ids === undefined || ids.has(tenant.id.toString()))
      .filter(
        (tenant) =>
          needle === undefined ||
          foldCase(tenant.name).includes(needle) ||
          foldCase(tenant.slug.value).includes(needle),
      )
      .map((tenant): MerchantRecord => ({ tenant, createdAt: this.createdAtOf(tenant) }))
      .sort(newestFirst);
    const { after } = query;
    const keyset =
      after === undefined
        ? matching
        : matching.filter((record) => isOlderThan(record, after.createdAt, after.id));
    return Promise.resolve({
      items: keyset.slice(0, query.limit),
      hasNextPage: keyset.length > query.limit,
      total: matching.length,
    });
  }

  findRecord(id: string): Promise<MerchantRecord | null> {
    const tenant = this.store.get(id);
    return Promise.resolve(
      tenant === undefined ? null : { tenant, createdAt: this.createdAtOf(tenant) },
    );
  }

  countByStatus(): Promise<TenantStatusCounts> {
    const counts = { active: 0, suspended: 0, cancelled: 0 };
    for (const tenant of this.store.values()) counts[tenant.status] += 1;
    return Promise.resolve(counts);
  }

  private createdAtOf(tenant: Tenant): Date {
    return this.createdAt.get(tenant.id.toString()) ?? new Date(0);
  }
}

/** NFC + locale-aware lower-casing on both sides, as the contract's matching rule says. */
function foldCase(value: string): string {
  return value.normalize("NFC").toLocaleLowerCase();
}

function newestFirst(a: MerchantRecord, b: MerchantRecord): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime();
  if (byTime !== 0) return byTime;
  const left = a.tenant.id.toString();
  const right = b.tenant.id.toString();
  return left < right ? 1 : left > right ? -1 : 0;
}

function isOlderThan(record: MerchantRecord, createdAt: Date, id: string): boolean {
  const time = record.createdAt.getTime();
  return (
    time < createdAt.getTime() || (time === createdAt.getTime() && record.tenant.id.toString() < id)
  );
}

export class InMemoryWorkspaceRepository implements WorkspaceRepository {
  private readonly store = new Map<string, Workspace>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryTenancyRepositoriesDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(workspace: Workspace, tx?: unknown): Promise<void> {
    this.store.set(workspace.id.toString(), workspace);
    await this.outbox.write(workspace.pullDomainEvents(), this.context, tx);
  }

  async findById(id: string): Promise<Workspace | null> {
    return this.store.get(id) ?? null;
  }

  async findByTenantRefAndName(tenantRef: string, name: string): Promise<Workspace | null> {
    for (const workspace of this.store.values()) {
      if (workspace.tenantRef === tenantRef && workspace.name === name) return workspace;
    }
    return null;
  }

  /** Prefers an active `"production"` workspace; falls back to the first active workspace found (insertion order). */
  async findCurrent(): Promise<Workspace | null> {
    let fallback: Workspace | null = null;
    for (const workspace of this.store.values()) {
      if (workspace.status !== "active") continue;
      if (workspace.env === "production") return workspace;
      fallback ??= workspace;
    }
    return fallback;
  }

  async list(page: CursorPage): Promise<Paginated<Workspace>> {
    return paginate([...this.store.values()], page);
  }
}

export class InMemoryShopDomainRepository implements ShopDomainRepository {
  private readonly store = new Map<string, ShopDomain>();

  async save(domain: ShopDomain): Promise<void> {
    this.store.set(domain.id.toString(), domain);
  }

  async findById(id: string): Promise<ShopDomain | null> {
    return this.store.get(id) ?? null;
  }

  async findByHostname(hostname: string): Promise<ShopDomain | null> {
    for (const domain of this.store.values()) {
      if (domain.hostname.value === hostname) return domain;
    }
    return null;
  }

  async listByShop(shopRef: string): Promise<readonly ShopDomain[]> {
    return [...this.store.values()]
      .filter((domain) => domain.shopRef === shopRef)
      .sort((a, b) => a.hostname.value.localeCompare(b.hostname.value));
  }
}

export class InMemoryStaffDirectoryRepository implements StaffDirectoryRepository {
  private readonly store = new Map<string, StaffDirectoryEntry>();
  private readonly createdAt = new Map<string, Date>();
  private readonly now: () => Date;

  constructor(deps: { readonly now?: () => Date } = {}) {
    this.now = deps.now ?? (() => new Date());
  }

  findByEmail(email: string): Promise<StaffDirectoryEntry | null> {
    return Promise.resolve(this.store.get(email) ?? null);
  }

  create(entry: StaffDirectoryEntry): Promise<void> {
    // Synchronous check-and-set: two concurrent callers cannot both pass it.
    if (this.store.has(entry.email)) {
      return Promise.reject(new ConflictError("Email already has a store"));
    }
    this.store.set(entry.email, entry);
    this.createdAt.set(entry.email, this.now());
    return Promise.resolve();
  }

  save(entry: StaffDirectoryEntry): Promise<void> {
    if (!this.store.has(entry.email)) {
      return Promise.reject(new Error("staff directory entry does not exist"));
    }
    this.store.set(entry.email, entry);
    return Promise.resolve();
  }

  delete(entry: StaffDirectoryEntry): Promise<boolean> {
    const current = this.store.get(entry.email);
    if (
      current === undefined ||
      current.shopId !== entry.shopId ||
      current.ownerExternalId !== entry.ownerExternalId
    ) {
      return Promise.resolve(false);
    }
    this.store.delete(entry.email);
    this.createdAt.delete(entry.email);
    return Promise.resolve(true);
  }

  /** The entry with the smallest `(createdAt, email)` per shop — never insertion order. */
  ownerEmailsOf(shopIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const wanted = new Set(shopIds);
    const earliest = new Map<string, { readonly email: string; readonly createdAt: number }>();
    for (const entry of this.store.values()) {
      if (!wanted.has(entry.shopId)) continue;
      const createdAt = (this.createdAt.get(entry.email) ?? new Date(0)).getTime();
      const best = earliest.get(entry.shopId);
      if (
        best === undefined ||
        createdAt < best.createdAt ||
        (createdAt === best.createdAt && entry.email < best.email)
      ) {
        earliest.set(entry.shopId, { email: entry.email, createdAt });
      }
    }
    const owners = new Map<string, string>();
    for (const [shopId, { email }] of earliest) owners.set(shopId, email);
    return Promise.resolve(owners);
  }
}

interface StoreSettingsRecord {
  readonly settings: StoreSettings;
  readonly siteTypeSettledAt: Date | null;
}

/**
 * Mirrors the Prisma adapter: a save keeps the stored site type (a new row gets "store"), and the
 * type changes only in `settleSignupSiteType`. Every operation is synchronous up to its return, so
 * check-and-set is atomic exactly like the single-row SQL writes.
 */
export class InMemoryStoreSettingsRepository implements StoreSettingsRepository {
  private readonly rows = new Map<string, StoreSettingsRecord>();

  get(tenantId: string): Promise<StoreSettings | null> {
    return Promise.resolve(this.rows.get(tenantId)?.settings ?? null);
  }

  save(tenantId: string, settings: StoreSettings): Promise<void> {
    this.write(tenantId, settings);
    return Promise.resolve();
  }

  modify(
    tenantId: string,
    change: (current: StoreSettings) => StoreSettings,
  ): Promise<StoreSettings> {
    const current = this.rows.get(tenantId)?.settings ?? StoreSettings.defaults();
    return Promise.resolve(this.write(tenantId, change(current)));
  }

  settleSignupSiteType(tenantId: string, requested: SiteType, at: Date): Promise<SiteType> {
    const row = this.rows.get(tenantId);
    if (row === undefined) {
      this.rows.set(tenantId, {
        settings: StoreSettings.defaults().withSiteType(requested),
        siteTypeSettledAt: at,
      });
      return Promise.resolve(requested);
    }
    if (row.siteTypeSettledAt === null) {
      this.rows.set(tenantId, {
        settings: row.settings.withSiteType(requested),
        siteTypeSettledAt: at,
      });
      return Promise.resolve(requested);
    }
    return Promise.resolve(row.settings.siteType);
  }

  /** Stores `settings` with the type already persisted (never the incoming one); returns the row. */
  private write(tenantId: string, settings: StoreSettings): StoreSettings {
    const existing = this.rows.get(tenantId);
    const persisted = settings.withSiteType(existing?.settings.siteType ?? "store");
    this.rows.set(tenantId, {
      settings: persisted,
      siteTypeSettledAt: existing?.siteTypeSettledAt ?? null,
    });
    return persisted;
  }
}
