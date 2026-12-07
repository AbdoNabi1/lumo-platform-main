import {
  runInTenantTransaction,
  runReadScoped,
  type Database,
  type TransactionClient,
} from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import { ConcurrencyError, ConflictError } from "@platform/utils";
import type { Prisma } from "@prisma/client";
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
import { StaffDirectoryEntry, type StaffDirectoryStatus } from "../domain/staff-directory";
import { StoreSettings, type SiteType } from "../domain/store-settings";
import type { Tenant } from "../domain/tenant";
import type { Workspace } from "../domain/workspace";
import {
  ShopDomainMapper,
  StoreSettingsMapper,
  TenantMapper,
  WorkspaceMapper,
  type ShopDomainRow,
  type TenantRow,
  type WorkspaceRow,
} from "./mappers";

export interface PrismaTenancyRepositoriesDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
  readonly tenantId: string;
}

export class PrismaTenantRepository implements TenantRepository {
  private readonly deps: PrismaTenancyRepositoriesDeps;

  constructor(deps: PrismaTenancyRepositoriesDeps) {
    this.deps = deps;
  }

  async save(tenant: Tenant, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    const tenantId = this.deps.tenantId;
    const id = tenant.id.toString();
    const row = TenantMapper.toRow(tenant, tenantId);
    if (tenant.version === 0) {
      await client.tenant.create({
        data: { ...row, branding: row.branding },
      });
    } else {
      const updated = await client.tenant.updateMany({
        where: { id, tenantId, version: tenant.version },
        data: {
          name: row.name,
          status: row.status,
          isolationTier: row.isolationTier,
          branding: row.branding,
          subscriptionRef: row.subscriptionRef,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) throw new ConcurrencyError(`Tenant ${id} was modified concurrently`);
    }
    await this.deps.outbox.write(tenant.pullDomainEvents(), this.deps.context, client);
  }

  async findById(id: string, tx?: unknown): Promise<Tenant | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.tenant.findFirst({ where: { id, tenantId: this.deps.tenantId } });
    return row === null ? null : TenantMapper.toDomain(row as TenantRow);
  }

  async findBySlug(slug: string, tx?: unknown): Promise<Tenant | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.tenant.findFirst({ where: { slug, tenantId: this.deps.tenantId } });
    return row === null ? null : TenantMapper.toDomain(row as TenantRow);
  }

  async list(page: CursorPage, tx?: unknown): Promise<Paginated<Tenant>> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await client.tenant.findMany({
      where: { tenantId: this.deps.tenantId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: limit + 1,
    });
    return buildPaginatedPage(
      rows.map((row) => TenantMapper.toDomain(row as TenantRow)),
      limit,
      (t) => t.id.toString(),
    );
  }

  async search(query: MerchantSearchQuery, tx?: unknown): Promise<MerchantSearchResult> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const tenantId = this.deps.tenantId;
    const { status, ids, after, limit } = query;
    if (ids !== undefined && ids.length === 0) return { items: [], hasNextPage: false, total: 0 };
    // Wildcards are escaped here, in the adapter only (OQ-9); the in-memory twin matches the raw text.
    const text = query.text === undefined ? undefined : escapeLikePattern(query.text);
    const rows = await client.tenant.findMany({
      where: {
        tenantId,
        ...(status === undefined ? {} : { status }),
        ...(ids === undefined ? {} : { id: { in: [...ids] } }),
        ...(text === undefined
          ? {}
          : {
              OR: [
                { name: { contains: text, mode: "insensitive" as const } },
                { slug: { contains: text, mode: "insensitive" as const } },
              ],
            }),
        ...(after === undefined
          ? {}
          : {
              AND: [
                {
                  OR: [
                    { createdAt: { lt: after.createdAt } },
                    { AND: [{ createdAt: after.createdAt }, { id: { lt: after.id } }] },
                  ],
                },
              ],
            }),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });
    const total = await client.tenant.count({
      where: {
        tenantId,
        ...(status === undefined ? {} : { status }),
        ...(ids === undefined ? {} : { id: { in: [...ids] } }),
        ...(text === undefined
          ? {}
          : {
              OR: [
                { name: { contains: text, mode: "insensitive" as const } },
                { slug: { contains: text, mode: "insensitive" as const } },
              ],
            }),
      },
    });
    const hasNextPage = rows.length > limit;
    const page = hasNextPage ? rows.slice(0, limit) : rows;
    return {
      items: page.map((row) => ({
        tenant: TenantMapper.toDomain(row as TenantRow),
        createdAt: row.createdAt,
      })),
      hasNextPage,
      total,
    };
  }

  async findRecord(id: string, tx?: unknown): Promise<MerchantRecord | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.tenant.findFirst({ where: { id, tenantId: this.deps.tenantId } });
    return row === null
      ? null
      : { tenant: TenantMapper.toDomain(row as TenantRow), createdAt: row.createdAt };
  }

  async countByStatus(tx?: unknown): Promise<TenantStatusCounts> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const groups = await client.tenant.groupBy({
      by: ["status"],
      where: { tenantId: this.deps.tenantId },
      _count: { _all: true },
    });
    const counts = { active: 0, suspended: 0, cancelled: 0 };
    for (const group of groups) {
      if (
        group.status === "active" ||
        group.status === "suspended" ||
        group.status === "cancelled"
      ) {
        counts[group.status] = group._count._all;
      }
    }
    return counts;
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) throw new Error("requires transaction client (ADR-0003)");
    return tx as TransactionClient;
  }
}

export class PrismaWorkspaceRepository implements WorkspaceRepository {
  private readonly deps: PrismaTenancyRepositoriesDeps;

  constructor(deps: PrismaTenancyRepositoriesDeps) {
    this.deps = deps;
  }

  async save(workspace: Workspace, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    const tenantId = this.deps.tenantId;
    const id = workspace.id.toString();
    const row = WorkspaceMapper.toRow(workspace, tenantId);
    if (workspace.version === 0) {
      await client.workspace.create({
        data: { ...row, config: row.config as Prisma.InputJsonValue },
      });
    } else {
      const updated = await client.workspace.updateMany({
        where: { id, tenantId, version: workspace.version },
        data: {
          name: row.name,
          status: row.status,
          config: row.config as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0)
        throw new ConcurrencyError(`Workspace ${id} was modified concurrently`);
    }
    await this.deps.outbox.write(workspace.pullDomainEvents(), this.deps.context, client);
  }

  async findById(id: string, tx?: unknown): Promise<Workspace | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.workspace.findFirst({ where: { id, tenantId: this.deps.tenantId } });
    return row === null ? null : WorkspaceMapper.toDomain(row as WorkspaceRow);
  }

  async findByTenantRefAndName(
    tenantRef: string,
    name: string,
    tx?: unknown,
  ): Promise<Workspace | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.workspace.findFirst({
      where: { tenantRef, name, tenantId: this.deps.tenantId },
    });
    return row === null ? null : WorkspaceMapper.toDomain(row as WorkspaceRow);
  }

  /** Prefers an active `"production"` workspace; falls back to the most-recently-updated active workspace of any env. */
  async findCurrent(tx?: unknown): Promise<Workspace | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const production = await client.workspace.findFirst({
      where: { tenantId: this.deps.tenantId, status: "active", env: "production" },
    });
    if (production !== null) return WorkspaceMapper.toDomain(production as WorkspaceRow);

    const fallback = await client.workspace.findFirst({
      where: { tenantId: this.deps.tenantId, status: "active" },
      orderBy: { updatedAt: "desc" },
    });
    return fallback === null ? null : WorkspaceMapper.toDomain(fallback as WorkspaceRow);
  }

  async list(page: CursorPage, tx?: unknown): Promise<Paginated<Workspace>> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await client.workspace.findMany({
      where: { tenantId: this.deps.tenantId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take: limit + 1,
    });
    return buildPaginatedPage(
      rows.map((row) => WorkspaceMapper.toDomain(row as WorkspaceRow)),
      limit,
      (w) => w.id.toString(),
    );
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) throw new Error("requires transaction client (ADR-0003)");
    return tx as TransactionClient;
  }
}

export class PrismaShopDomainRepository implements ShopDomainRepository {
  private readonly deps: PrismaTenancyRepositoriesDeps;

  constructor(deps: PrismaTenancyRepositoriesDeps) {
    this.deps = deps;
  }

  async save(domain: ShopDomain, tx?: unknown): Promise<void> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const tenantId = this.deps.tenantId;
    const id = domain.id.toString();
    const row = ShopDomainMapper.toRow(domain, tenantId);
    if (domain.version === 0) {
      await client.shopDomain.create({ data: row });
      return;
    }
    const updated = await client.shopDomain.updateMany({
      where: { id, tenantId, version: domain.version },
      data: {
        status: row.status,
        isPrimary: row.isPrimary,
        verifiedAt: row.verifiedAt,
        version: { increment: 1 },
      },
    });
    if (updated.count === 0)
      throw new ConcurrencyError(`ShopDomain ${id} was modified concurrently`);
  }

  async findById(id: string, tx?: unknown): Promise<ShopDomain | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.shopDomain.findFirst({ where: { id, tenantId: this.deps.tenantId } });
    return row === null ? null : ShopDomainMapper.toDomain(row as ShopDomainRow);
  }

  async findByHostname(hostname: string, tx?: unknown): Promise<ShopDomain | null> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const row = await client.shopDomain.findFirst({
      where: { hostname, tenantId: this.deps.tenantId },
    });
    return row === null ? null : ShopDomainMapper.toDomain(row as ShopDomainRow);
  }

  async listByShop(shopRef: string, tx?: unknown): Promise<readonly ShopDomain[]> {
    const client = (tx as TransactionClient | undefined) ?? this.deps.prisma;
    const rows = await client.shopDomain.findMany({
      where: { shopRef, tenantId: this.deps.tenantId },
      orderBy: { hostname: "asc" },
    });
    return rows.map((row) => ShopDomainMapper.toDomain(row as ShopDomainRow));
  }
}

/** Escapes `\`, `%` and `_` so user text is matched literally by Postgres `ILIKE` (backslash is its default escape). */
function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** ADR-0014: reuse the caller's `tx` if given, else scope the read via `runReadScoped`. */
function readScoped<T>(
  prisma: Database,
  tenantId: string,
  tx: unknown,
  run: (client: TransactionClient) => Promise<T>,
): Promise<T> {
  return tx !== undefined && tx !== null
    ? run(tx as TransactionClient)
    : runReadScoped(prisma, tenantId, run);
}

export class PrismaStoreSettingsRepository implements StoreSettingsRepository {
  private readonly deps: PrismaTenancyRepositoriesDeps;

  constructor(deps: PrismaTenancyRepositoriesDeps) {
    this.deps = deps;
  }

  async get(tenantId: string, tx?: unknown): Promise<StoreSettings | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.storeSettings.findFirst({ where: { tenantId } }),
    );
    return row === null ? null : StoreSettingsMapper.toDomain(row);
  }

  async save(tenantId: string, settings: StoreSettings, tx?: unknown): Promise<void> {
    const run = async (client: TransactionClient): Promise<void> => {
      await upsertSettings(client, tenantId, settings);
    };
    // Reuse the caller's transaction; without one, open our own so `app.tenant_id` is set for RLS.
    if (tx !== undefined && tx !== null) {
      await run(tx as TransactionClient);
      return;
    }
    await runInTenantTransaction(this.deps.prisma, tenantId, run);
  }

  async modify(
    tenantId: string,
    change: (current: StoreSettings) => StoreSettings,
  ): Promise<StoreSettings> {
    return runInTenantTransaction(this.deps.prisma, tenantId, async (client) => {
      const row = await client.storeSettings.findFirst({ where: { tenantId } });
      const next = change(
        row === null ? StoreSettings.defaults() : StoreSettingsMapper.toDomain(row),
      );
      // What the upsert returns is what is persisted (the site type is never part of the write).
      return StoreSettingsMapper.toDomain(await upsertSettings(client, tenantId, next));
    });
  }

  async settleSignupSiteType(tenantId: string, requested: SiteType, at: Date): Promise<SiteType> {
    return runInTenantTransaction(this.deps.prisma, tenantId, async (client) => {
      // Each statement is one atomic single-row write: a concurrent second settle blocks on the row
      // lock, re-evaluates `siteTypeSettledAt IS NULL` as false and then reads the winner's type.
      const created = await client.storeSettings.createMany({
        data: [{ tenantId, siteType: requested, siteTypeSettledAt: at }],
        skipDuplicates: true,
      });
      if (created.count === 0) {
        await client.storeSettings.updateMany({
          where: { tenantId, siteTypeSettledAt: null },
          data: { siteType: requested, siteTypeSettledAt: at },
        });
      }
      const row = await client.storeSettings.findFirst({ where: { tenantId } });
      if (row === null) throw new Error("store_settings row missing after settling the site type");
      return StoreSettingsMapper.toSiteType(row.siteType);
    });
  }
}

/** The one write path for settings: neither site-type column is in `create` or `update`. */
function upsertSettings(client: TransactionClient, tenantId: string, settings: StoreSettings) {
  const data = StoreSettingsMapper.toRow(settings);
  return client.storeSettings.upsert({
    where: { tenantId },
    create: { tenantId, ...data },
    update: data,
  });
}

/** Platform-scoped like `PrismaShopDomainRepository`: every row carries the deployment's `tenantId`. */
export class PrismaStaffDirectoryRepository implements StaffDirectoryRepository {
  private readonly deps: PrismaTenancyRepositoriesDeps;

  constructor(deps: PrismaTenancyRepositoriesDeps) {
    this.deps = deps;
  }

  async findByEmail(email: string, tx?: unknown): Promise<StaffDirectoryEntry | null> {
    const tenantId = this.deps.tenantId;
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.staffDirectoryEntry.findFirst({ where: { email, tenantId } }),
    );
    return row === null
      ? null
      : StaffDirectoryEntry.restore({
          email: row.email,
          shopId: row.shopRef,
          ownerExternalId: row.ownerExternalId,
          status: row.status as StaffDirectoryStatus,
        });
  }

  async create(entry: StaffDirectoryEntry, tx?: unknown): Promise<void> {
    const tenantId = this.deps.tenantId;
    await this.inTransaction(tx, async (client) => {
      try {
        await client.staffDirectoryEntry.create({
          data: {
            tenantId,
            email: entry.email,
            shopRef: entry.shopId,
            ownerExternalId: entry.ownerExternalId,
            status: entry.status,
          },
        });
      } catch (error) {
        // P2002 = unique constraint violation: the email already has a store (the primary key).
        if ((error as { code?: unknown } | null)?.code === "P2002") {
          throw new ConflictError("Email already has a store");
        }
        throw error;
      }
    });
  }

  async save(entry: StaffDirectoryEntry, tx?: unknown): Promise<void> {
    const tenantId = this.deps.tenantId;
    await this.inTransaction(tx, async (client) => {
      const updated = await client.staffDirectoryEntry.updateMany({
        where: { email: entry.email, tenantId },
        data: {
          shopRef: entry.shopId,
          ownerExternalId: entry.ownerExternalId,
          status: entry.status,
        },
      });
      if (updated.count === 0) throw new Error("staff directory entry does not exist");
    });
  }

  async delete(entry: StaffDirectoryEntry, tx?: unknown): Promise<boolean> {
    const tenantId = this.deps.tenantId;
    let removed = 0;
    await this.inTransaction(tx, async (client) => {
      const result = await client.staffDirectoryEntry.deleteMany({
        where: {
          email: entry.email,
          tenantId,
          shopRef: entry.shopId,
          ownerExternalId: entry.ownerExternalId,
        },
      });
      removed = result.count;
    });
    return removed > 0;
  }

  /** Owner = the earliest row of the shop (`created_at` ASC, `email` ASC); one owner-only read per shop. */
  async ownerEmailsOf(
    shopIds: readonly string[],
    tx?: unknown,
  ): Promise<ReadonlyMap<string, string>> {
    const owners = new Map<string, string>();
    if (shopIds.length === 0) return owners;
    const tenantId = this.deps.tenantId;
    const distinct = [...new Set(shopIds)];
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      Promise.all(
        distinct.map((id) =>
          client.staffDirectoryEntry.findFirst({
            where: { tenantId, shopRef: id },
            orderBy: [{ createdAt: "asc" }, { email: "asc" }],
            select: { email: true },
          }),
        ),
      ),
    );
    distinct.forEach((id, index) => {
      const row = rows[index];
      if (row !== null && row !== undefined) owners.set(id, row.email);
    });
    return owners;
  }

  /** Reuse the caller's transaction; without one, open our own so `app.tenant_id` is set for RLS. */
  private async inTransaction(
    tx: unknown,
    run: (client: TransactionClient) => Promise<void>,
  ): Promise<void> {
    if (tx !== undefined && tx !== null) {
      await run(tx as TransactionClient);
      return;
    }
    await runInTenantTransaction(this.deps.prisma, this.deps.tenantId, run);
  }
}
