import { Prisma } from "@prisma/client";
import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import { ConcurrencyError, ConflictError } from "@platform/utils";
import type { Brand } from "../domain/brand";
import type { BrandRepository } from "../domain/brand-repository";
import type { Category } from "../domain/category";
import type { CategoryRepository } from "../domain/category-repository";
import type { Collection } from "../domain/collection";
import type { CollectionRepository } from "../domain/collection-repository";
import type { Product } from "../domain/product";
import {
  clampNewestLimit,
  type NewestProductsReader,
  type ProductBatchReader,
  type ProductRepository,
  type VariantCurrencyRelabeler,
} from "../domain/product-repository";
import type {
  ProductListFilter,
  ProductListQueryReader,
} from "../domain/product-list-query-reader";
import type { PublishStateValue } from "../domain/value-objects/publish-state";
import type {
  CatalogVariantEntry,
  VariantListQuery,
  VariantListReader,
} from "../domain/variant-list-reader";
import {
  BrandMapper,
  CategoryMapper,
  CollectionMapper,
  ProductMapper,
  type ProductRow,
  type VariantRow,
} from "./catalog.mappers";

/** `selection` is a `Json?` column holding option name → chosen value; anything else reads as "no options". */
function toSelectionValues(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return null;
  const values: Record<string, string> = {};
  for (const [name, chosen] of entries) {
    if (typeof chosen !== "string") return null;
    values[name] = chosen;
  }
  return values;
}

/** Prisma requires an explicit SQL-NULL sentinel for nullable `Json?` columns — bare `null` is ambiguous. */
function jsonOrDbNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}

/**
 * ADR-0014 (WP-10, T10.3): no `tenantId` field — every repository built from these deps is a
 * tenant-agnostic singleton; every method takes `tenantId` per call instead.
 */
export interface PrismaCatalogRepositoryDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
}

function requireTx(tx: unknown, repo: string): TransactionClient {
  if (tx === undefined || tx === null) {
    throw new Error(`${repo}.save requires the unit of work's transaction client (ADR-0003).`);
  }
  return tx as TransactionClient;
}

/** Reuses the caller's `tx` if given (its transaction already carries `app.tenant_id`, ADR-0014 point 2); otherwise opens one via `runReadScoped` (ADR-0014 point 3). */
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Production `ProductRepository` on the `catalog` schema. The variant set is owned by the
 * aggregate; each save reconciles it (create-missing, delete-removed, update-changed).
 * Optimistic locking + same-transaction outbox per ADR-0003.
 */
export class PrismaProductRepository
  implements
    ProductRepository,
    VariantCurrencyRelabeler,
    ProductBatchReader,
    NewestProductsReader,
    VariantListReader,
    ProductListQueryReader
{
  private readonly deps: PrismaCatalogRepositoryDeps;

  constructor(deps: PrismaCatalogRepositoryDeps) {
    this.deps = deps;
  }

  async relabelCurrency(currency: string, tenantId: string, tx?: unknown): Promise<number> {
    const client = requireTx(tx, "PrismaProductRepository");
    const updated = await client.productVariant.updateMany({
      where: { tenantId, NOT: { currency } },
      data: { currency },
    });
    return updated.count;
  }

  async save(product: Product, tenantId: string, tx?: unknown): Promise<void> {
    const client = requireTx(tx, "PrismaProductRepository");

    const productRow = ProductMapper.toProductRow(product, tenantId);
    const productData = { ...productRow, seo: jsonOrDbNull(productRow.seo) };
    if (product.version === 0) {
      await client.product.create({ data: productData });
    } else {
      const updated = await client.product.updateMany({
        where: { id: product.id.toString(), tenantId, version: product.version },
        data: { ...productData, version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `Product ${product.id.toString()} was modified concurrently (expected version ${product.version})`,
        );
      }
    }

    const variantIds = product.variants.map((v) => v.id.toString());
    await client.productVariant.deleteMany({
      where: { productId: product.id.toString(), tenantId, id: { notIn: variantIds } },
    });
    for (const row of ProductMapper.toVariantRows(product, tenantId)) {
      const data = { ...row, selection: jsonOrDbNull(row.selection) };
      // Scoped to (id, tenantId) rather than `upsert`ed by id alone (G-76): an id collision with
      // another tenant's variant then fails create's own primary-key constraint instead of
      // overwriting that tenant's row.
      const updated = await client.productVariant.updateMany({
        where: { id: row.id, tenantId },
        data,
      });
      if (updated.count === 0) {
        await client.productVariant.create({ data });
      }
    }

    await this.deps.outbox.write(
      product.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  async findById(id: string, tenantId: string, tx?: unknown): Promise<Product | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findFirst({
        where: { id, tenantId, deletedAt: null },
        include: { variants: true },
      }),
    );
    return row === null
      ? null
      : ProductMapper.toDomain(
          // Prisma row's `options: JsonValue` has no structural overlap with `ProductRow`'s
          // `readonly { name: string; values: readonly string[] }[]` (comparability fails).
          row as unknown as ProductRow,
          row.variants as VariantRow[],
        );
  }

  async listNewestListed(
    limit: number,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly Product[]> {
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findMany({
        where: { tenantId, deletedAt: null, publishState: "published" },
        include: { variants: true },
        orderBy: { id: "desc" },
        take: clampNewestLimit(limit),
      }),
    );
    return rows.map((row) =>
      ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]),
    );
  }

  async findByIds(
    ids: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly Product[]> {
    // `id` is a uuid column: a non-uuid string inside `in` fails the whole query instead of matching nothing.
    const wanted = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id));
    if (wanted.length === 0) return [];
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findMany({
        where: { tenantId, deletedAt: null, id: { in: wanted } },
        include: { variants: true },
      }),
    );
    return rows.map((row) =>
      ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]),
    );
  }

  async findBySlug(slug: string, tenantId: string, tx?: unknown): Promise<Product | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findFirst({
        where: { slug, tenantId, deletedAt: null },
        include: { variants: true },
      }),
    );
    return row === null
      ? null
      : ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]);
  }

  async findBySku(sku: string, tenantId: string, tx?: unknown): Promise<Product | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findFirst({
        where: { sku, tenantId, deletedAt: null },
        include: { variants: true },
      }),
    );
    return row === null
      ? null
      : ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]);
  }

  async delete(product: Product, tenantId: string, tx?: unknown): Promise<void> {
    await this.save(product, tenantId, tx);
  }

  async list(page: CursorPage, tenantId: string, tx?: unknown): Promise<Paginated<Product>> {
    return this.paginate({}, page, tenantId, tx);
  }

  async search(
    query: string,
    page: CursorPage,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Product>> {
    return this.paginate(
      {
        OR: [
          { name: { contains: query, mode: "insensitive" } },
          { sku: { contains: query, mode: "insensitive" } },
          { slug: { contains: query, mode: "insensitive" } },
        ],
      },
      page,
      tenantId,
      tx,
    );
  }

  /**
   * Wave 3a-2 T4: the Products page's filtered, explicitly sorted listing. Keyset on the product id (ids are
   * time-ordered): `created_desc` → `id < after` ordered `id desc`, `created_asc` → `id > after` ordered `id asc`.
   */
  async listFiltered(
    filter: ProductListFilter,
    page: { readonly first?: number; readonly after?: string },
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Product>> {
    const limit = normalizePageSize(page.first);
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const descending = filter.sort === "created_desc";
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(filter.status !== undefined ? { publishState: filter.status } : {}),
          ...(filter.brandId !== undefined ? { brandId: filter.brandId } : {}),
          ...(filter.productType !== undefined
            ? { productType: { equals: filter.productType, mode: "insensitive" as const } }
            : {}),
          ...(filter.tag !== undefined ? { tags: { has: filter.tag } } : {}),
          ...(filter.query !== undefined
            ? {
                OR: [
                  { name: { contains: filter.query, mode: "insensitive" as const } },
                  { sku: { contains: filter.query, mode: "insensitive" as const } },
                  { slug: { contains: filter.query, mode: "insensitive" as const } },
                ],
              }
            : {}),
          ...(after ? { id: descending ? { lt: after } : { gt: after } } : {}),
        },
        include: { variants: true },
        orderBy: { id: descending ? "desc" : "asc" },
        take: limit + 1,
      }),
    );
    const products = rows.map((row) =>
      ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]),
    );
    return buildPaginatedPage(products, limit, (p) => p.id.toString());
  }

  async listVariants(
    query: VariantListQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<CatalogVariantEntry>> {
    const limit = normalizePageSize(query.first);
    const after = query.after !== undefined ? decodeCursor(query.after) : undefined;
    const needle = query.query;
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.productVariant.findMany({
        where: {
          tenantId,
          product: { deletedAt: null },
          ...(after ? { id: { gt: after } } : {}),
          ...(query.tracked === undefined ? {} : { tracksInventory: query.tracked }),
          ...(needle !== undefined && needle.length > 0
            ? {
                OR: [
                  { sku: { contains: needle, mode: "insensitive" as const } },
                  { barcode: { contains: needle, mode: "insensitive" as const } },
                  { product: { name: { contains: needle, mode: "insensitive" as const } } },
                ],
              }
            : {}),
        },
        include: {
          product: {
            select: {
              id: true,
              name: true,
              publishState: true,
              mediaRefs: true,
              variants: { select: { id: true, tracksInventory: true }, orderBy: { id: "asc" } },
            },
          },
        },
        orderBy: { id: "asc" },
        take: limit + 1,
      }),
    );
    const entries = rows.map((row): CatalogVariantEntry => ({
      productId: row.product.id,
      variantId: row.id,
      productName: row.product.name,
      selection: toSelectionValues(row.selection),
      sku: row.sku,
      barcode: row.barcode,
      tracksInventory: row.tracksInventory,
      inventoryPolicy: row.inventoryPolicy === "continue" ? "continue" : "deny",
      productStatus: row.product.publishState as PublishStateValue,
      variantMediaRef: row.mediaRef,
      productMediaRefs: [...row.product.mediaRefs],
      productVariants: row.product.variants.map((sibling) => ({
        id: sibling.id,
        tracksInventory: sibling.tracksInventory,
      })),
    }));
    return buildPaginatedPage(entries, limit, (entry) => entry.variantId);
  }

  private async paginate(
    where: Record<string, unknown>,
    page: CursorPage,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Product>> {
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.product.findMany({
        where: {
          ...where,
          tenantId,
          deletedAt: null,
          ...(after ? { id: { gt: after } } : {}),
        },
        include: { variants: true },
        orderBy: { id: "asc" },
        take: limit + 1,
      }),
    );
    // Prisma row's `options: JsonValue` has no structural overlap with `ProductRow`'s
    // `readonly { name: string; values: readonly string[] }[]` (comparability fails).
    const products = rows.map((row) =>
      ProductMapper.toDomain(row as unknown as ProductRow, row.variants as VariantRow[]),
    );
    return buildPaginatedPage(products, limit, (p) => p.id.toString());
  }
}

/**
 * A create whose slug the unique index refuses: held by a deleted record, or taken since the use
 * case looked. The caller gets the ordinary "already exists" conflict instead of a failure.
 */
async function createWithFreeSlug(what: string, create: () => Promise<unknown>): Promise<void> {
  try {
    await create();
  } catch (error) {
    const slugTaken =
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002" &&
      JSON.stringify(error.meta?.["target"] ?? null).includes("slug");
    if (!slugTaken) throw error;
    throw new ConflictError(`A ${what} with this slug already exists`, { cause: error });
  }
}

/** Production `CategoryRepository` on the `catalog` schema (ADR-0003 locking + same-tx outbox). */
export class PrismaCategoryRepository implements CategoryRepository {
  private readonly deps: PrismaCatalogRepositoryDeps;

  constructor(deps: PrismaCatalogRepositoryDeps) {
    this.deps = deps;
  }

  async save(category: Category, tenantId: string, tx?: unknown): Promise<void> {
    const client = requireTx(tx, "PrismaCategoryRepository");

    if (category.version === 0) {
      await createWithFreeSlug("category", () =>
        client.category.create({ data: CategoryMapper.toRow(category, tenantId) }),
      );
    } else {
      const updated = await client.category.updateMany({
        where: { id: category.id.toString(), tenantId, version: category.version },
        data: { ...CategoryMapper.toRow(category, tenantId), version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `Category ${category.id.toString()} was modified concurrently (expected version ${category.version})`,
        );
      }
    }

    await this.deps.outbox.write(
      category.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  async findById(id: string, tenantId: string, tx?: unknown): Promise<Category | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.category.findFirst({ where: { id, tenantId, deletedAt: null } }),
    );
    return row === null ? null : CategoryMapper.toDomain(row);
  }

  async findBySlug(slug: string, tenantId: string, tx?: unknown): Promise<Category | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.category.findFirst({ where: { slug, tenantId, deletedAt: null } }),
    );
    return row === null ? null : CategoryMapper.toDomain(row);
  }

  async delete(category: Category, tenantId: string, tx?: unknown): Promise<void> {
    await this.save(category, tenantId, tx);
  }

  async list(page: CursorPage, tenantId: string, tx?: unknown): Promise<Paginated<Category>> {
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.category.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: "asc" },
        take: limit + 1,
      }),
    );
    return buildPaginatedPage(
      rows.map((row) => CategoryMapper.toDomain(row)),
      limit,
      (c) => c.id.toString(),
    );
  }

  async hasChildren(id: string, tenantId: string, tx?: unknown): Promise<boolean> {
    const child = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.category.findFirst({
        where: { parentId: id, tenantId, deletedAt: null },
        select: { id: true },
      }),
    );
    return child !== null;
  }
}

/** Production `BrandRepository` on the `catalog` schema (Commerce Sprint 1). */
export class PrismaBrandRepository implements BrandRepository {
  private readonly deps: PrismaCatalogRepositoryDeps;

  constructor(deps: PrismaCatalogRepositoryDeps) {
    this.deps = deps;
  }

  async save(brand: Brand, tenantId: string, tx?: unknown): Promise<void> {
    const client = requireTx(tx, "PrismaBrandRepository");

    if (brand.version === 0) {
      await createWithFreeSlug("brand", () =>
        client.brand.create({ data: BrandMapper.toRow(brand, tenantId) }),
      );
    } else {
      const updated = await client.brand.updateMany({
        where: { id: brand.id.toString(), tenantId, version: brand.version },
        data: { ...BrandMapper.toRow(brand, tenantId), version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `Brand ${brand.id.toString()} was modified concurrently (expected version ${brand.version})`,
        );
      }
    }

    await this.deps.outbox.write(
      brand.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  async findById(id: string, tenantId: string, tx?: unknown): Promise<Brand | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.brand.findFirst({ where: { id, tenantId, deletedAt: null } }),
    );
    return row === null ? null : BrandMapper.toDomain(row);
  }

  async findBySlug(slug: string, tenantId: string, tx?: unknown): Promise<Brand | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.brand.findFirst({ where: { slug, tenantId, deletedAt: null } }),
    );
    return row === null ? null : BrandMapper.toDomain(row);
  }

  async delete(brand: Brand, tenantId: string, tx?: unknown): Promise<void> {
    await this.save(brand, tenantId, tx);
  }

  async list(page: CursorPage, tenantId: string, tx?: unknown): Promise<Paginated<Brand>> {
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.brand.findMany({
        where: {
          tenantId,
          deletedAt: null,
          ...(after ? { id: { gt: after } } : {}),
        },
        orderBy: { id: "asc" },
        take: limit + 1,
      }),
    );
    return buildPaginatedPage(
      rows.map((row) => BrandMapper.toDomain(row)),
      limit,
      (b) => b.id.toString(),
    );
  }
}

/** Production `CollectionRepository` on the `catalog` schema (Sprint 7.0). */
export class PrismaCollectionRepository implements CollectionRepository {
  private readonly deps: PrismaCatalogRepositoryDeps;

  constructor(deps: PrismaCatalogRepositoryDeps) {
    this.deps = deps;
  }

  async save(collection: Collection, tenantId: string, tx?: unknown): Promise<void> {
    const client = requireTx(tx, "PrismaCollectionRepository");
    const row = CollectionMapper.toRow(collection, tenantId);

    if (collection.version === 0) {
      await createWithFreeSlug("collection", () => client.collection.create({ data: row }));
    } else {
      const updated = await client.collection.updateMany({
        where: { id: row.id, tenantId, version: collection.version },
        data: { ...row, version: { increment: 1 } },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `Collection ${row.id} was modified concurrently (expected version ${collection.version})`,
        );
      }
    }

    // Reconcile the ordered item set (mirrors ProductVariant reconciliation above).
    await client.collectionItem.deleteMany({ where: { collectionId: row.id, tenantId } });
    const items = CollectionMapper.toItemRows(collection, tenantId);
    if (items.length > 0) {
      await client.collectionItem.createMany({ data: items });
    }

    await this.deps.outbox.write(
      collection.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  async findById(id: string, tenantId: string, tx?: unknown): Promise<Collection | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.collection.findFirst({
        where: { id, tenantId, deletedAt: null },
        include: { items: true },
      }),
    );
    return row === null ? null : CollectionMapper.toDomain(row, row.items);
  }

  async findByIds(
    ids: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly Collection[]> {
    // `id` is a uuid column: a non-uuid string inside `in` fails the whole query instead of matching nothing.
    const wanted = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id));
    if (wanted.length === 0) return [];
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.collection.findMany({
        where: { tenantId, deletedAt: null, id: { in: wanted } },
        include: { items: true },
      }),
    );
    return rows.map((row) => CollectionMapper.toDomain(row, row.items));
  }

  async findBySlug(slug: string, tenantId: string, tx?: unknown): Promise<Collection | null> {
    const row = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.collection.findFirst({
        where: { slug, tenantId, deletedAt: null },
        include: { items: true },
      }),
    );
    return row === null ? null : CollectionMapper.toDomain(row, row.items);
  }

  async delete(collection: Collection, tenantId: string, tx?: unknown): Promise<void> {
    await this.save(collection, tenantId, tx);
  }

  async list(page: CursorPage, tenantId: string, tx?: unknown): Promise<Paginated<Collection>> {
    return this.paginate({}, page, tenantId, tx);
  }

  async search(
    query: string,
    page: CursorPage,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Collection>> {
    return this.paginate(
      {
        OR: [
          { name: { contains: query, mode: "insensitive" } },
          { slug: { contains: query, mode: "insensitive" } },
        ],
      },
      page,
      tenantId,
      tx,
    );
  }

  private async paginate(
    where: Record<string, unknown>,
    page: CursorPage,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Collection>> {
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const limit = normalizePageSize(page.first);
    const rows = await readScoped(this.deps.prisma, tenantId, tx, (client) =>
      client.collection.findMany({
        where: {
          ...where,
          tenantId,
          deletedAt: null,
          ...(after ? { id: { gt: after } } : {}),
        },
        include: { items: true },
        orderBy: { id: "asc" },
        take: limit + 1,
      }),
    );
    return buildPaginatedPage(
      rows.map((row) => CollectionMapper.toDomain(row, row.items)),
      limit,
      (c) => c.id.toString(),
    );
  }
}
