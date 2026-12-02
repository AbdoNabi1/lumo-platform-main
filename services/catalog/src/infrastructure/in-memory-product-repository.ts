import { buildPaginatedPage, decodeCursor, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import type { EventContext, OutboxWriter } from "@platform/messaging";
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
import type {
  CatalogVariantEntry,
  VariantListQuery,
  VariantListReader,
} from "../domain/variant-list-reader";

export interface InMemoryProductRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
}

/**
 * In-memory `ProductRepository`. On save it persists the aggregate and writes its pulled domain
 * events to the outbox (the standard pattern; a Prisma adapter does this inside the DB transaction).
 *
 * ADR-0014 (WP-10, T10.3): keyed by `(tenantId, productId)`, not just `productId` — `Product`
 * carries no `tenantId` of its own, so the store must key on it explicitly or a cross-tenant leak
 * here would be invisible to every isolation test.
 */
export class InMemoryProductRepository
  implements
    ProductRepository,
    VariantCurrencyRelabeler,
    ProductBatchReader,
    NewestProductsReader,
    VariantListReader,
    ProductListQueryReader
{
  private readonly store = new Map<
    string,
    { readonly tenantId: string; readonly product: Product }
  >();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryProductRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(product: Product, tenantId: string, tx?: unknown): Promise<void> {
    this.store.set(product.id.toString(), { tenantId, product });
    await this.outbox.write(product.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  async findById(id: string, tenantId: string): Promise<Product | null> {
    const entry = this.store.get(id);
    return entry !== undefined && entry.tenantId === tenantId && !entry.product.deleted
      ? entry.product
      : null;
  }

  findByIds(ids: readonly string[], tenantId: string): Promise<readonly Product[]> {
    const wanted = new Set(ids);
    return Promise.resolve(
      [...this.store.entries()]
        .filter(
          ([id, entry]) => wanted.has(id) && entry.tenantId === tenantId && !entry.product.deleted,
        )
        .map(([, entry]) => entry.product),
    );
  }

  listNewestListed(limit: number, tenantId: string): Promise<readonly Product[]> {
    return Promise.resolve(
      [...this.store.values()]
        .filter(
          (entry) =>
            entry.tenantId === tenantId && !entry.product.deleted && entry.product.status.isListed,
        )
        .map((entry) => entry.product)
        .sort((a, b) => b.id.toString().localeCompare(a.id.toString()))
        .slice(0, clampNewestLimit(limit)),
    );
  }

  async findBySlug(slug: string, tenantId: string): Promise<Product | null> {
    for (const entry of this.store.values()) {
      if (
        entry.tenantId === tenantId &&
        !entry.product.deleted &&
        entry.product.slug.value === slug
      ) {
        return entry.product;
      }
    }
    return null;
  }

  async findBySku(sku: string, tenantId: string): Promise<Product | null> {
    for (const entry of this.store.values()) {
      if (
        entry.tenantId === tenantId &&
        !entry.product.deleted &&
        entry.product.sku.value === sku
      ) {
        return entry.product;
      }
    }
    return null;
  }

  async delete(product: Product, tenantId: string, tx?: unknown): Promise<void> {
    await this.save(product, tenantId, tx);
  }

  relabelCurrency(currency: string, tenantId: string): Promise<number> {
    let changed = 0;
    for (const entry of this.store.values()) {
      if (entry.tenantId === tenantId) changed += entry.product.relabelCurrency(currency);
    }
    return Promise.resolve(changed);
  }

  async list(page: CursorPage, tenantId: string): Promise<Paginated<Product>> {
    return this.paginate(
      [...this.store.values()]
        .filter((entry) => entry.tenantId === tenantId && !entry.product.deleted)
        .map((entry) => entry.product),
      page,
    );
  }

  async search(query: string, page: CursorPage, tenantId: string): Promise<Paginated<Product>> {
    const needle = query.toLowerCase();
    const rows = [...this.store.values()]
      .filter(
        (entry) =>
          entry.tenantId === tenantId &&
          !entry.product.deleted &&
          (entry.product.name.toLowerCase().includes(needle) ||
            entry.product.sku.value.toLowerCase().includes(needle) ||
            entry.product.slug.value.toLowerCase().includes(needle)),
      )
      .map((entry) => entry.product);
    return this.paginate(rows, page);
  }

  listFiltered(
    filter: ProductListFilter,
    page: { readonly first?: number; readonly after?: string },
    tenantId: string,
  ): Promise<Paginated<Product>> {
    const needle = filter.query?.toLowerCase();
    const wantedType = filter.productType?.toLowerCase();
    const descending = filter.sort === "created_desc";
    const after = page.after;
    const limit = normalizePageSize(page.first);
    const rows = [...this.store.values()]
      .filter((entry) => entry.tenantId === tenantId && !entry.product.deleted)
      .map((entry) => entry.product)
      .filter(
        (product) =>
          (filter.status === undefined || product.status.value === filter.status) &&
          (filter.brandId === undefined || product.brand?.brandId === filter.brandId) &&
          (wantedType === undefined ||
            (product.details.productType ?? "").toLowerCase() === wantedType) &&
          (filter.tag === undefined || product.details.tags.includes(filter.tag)) &&
          (needle === undefined ||
            product.name.toLowerCase().includes(needle) ||
            product.sku.value.toLowerCase().includes(needle) ||
            product.slug.value.toLowerCase().includes(needle)),
      )
      .sort((a, b) =>
        descending
          ? b.id.toString().localeCompare(a.id.toString())
          : a.id.toString().localeCompare(b.id.toString()),
      )
      .filter((product) => {
        if (after === undefined) return true;
        const key = product.id.toString();
        return descending ? key < after : key > after;
      });
    return Promise.resolve(
      buildPaginatedPage(rows.slice(0, limit + 1), limit, (product) => product.id.toString()),
    );
  }

  listVariants(query: VariantListQuery, tenantId: string): Promise<Paginated<CatalogVariantEntry>> {
    const needle = query.query?.toLowerCase();
    const after = query.after !== undefined ? decodeCursor(query.after) : null;
    const limit = normalizePageSize(query.first);
    const entries: CatalogVariantEntry[] = [];
    for (const [productId, entry] of this.store) {
      if (entry.tenantId !== tenantId || entry.product.deleted) continue;
      const product = entry.product;
      const productVariants = product.variants
        .map((variant) => ({
          id: variant.id.toString(),
          tracksInventory: variant.attributes.tracksInventory,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const variant of product.variants) {
        const variantId = variant.id.toString();
        if (after !== null && !(variantId > after)) continue;
        if (query.tracked !== undefined && variant.attributes.tracksInventory !== query.tracked) {
          continue;
        }
        if (
          needle !== undefined &&
          needle.length > 0 &&
          !(
            product.name.toLowerCase().includes(needle) ||
            variant.sku.value.toLowerCase().includes(needle) ||
            (variant.attributes.barcode ?? "").toLowerCase().includes(needle)
          )
        ) {
          continue;
        }
        entries.push({
          productId,
          variantId,
          productName: product.name,
          selection: variant.selection === null ? null : { ...variant.selection.values },
          sku: variant.sku.value,
          barcode: variant.attributes.barcode,
          tracksInventory: variant.attributes.tracksInventory,
          inventoryPolicy: variant.attributes.inventoryPolicy,
          productStatus: product.status.value,
          variantMediaRef: variant.mediaRef,
          productMediaRefs: product.media.map((media) => media.assetId),
          productVariants,
        });
      }
    }
    entries.sort((a, b) => a.variantId.localeCompare(b.variantId));
    return Promise.resolve(
      buildPaginatedPage(entries.slice(0, limit + 1), limit, (row) => row.variantId),
    );
  }

  private paginate(rows: readonly Product[], page: CursorPage): Paginated<Product> {
    const sorted = [...rows].sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
    const after = page.after !== undefined ? decodeCursor(page.after) : null;
    const filtered = after === null ? sorted : sorted.filter((p) => p.id.toString() > after);
    const limit = normalizePageSize(page.first);
    return buildPaginatedPage(filtered.slice(0, limit + 1), limit, (p) => p.id.toString());
  }
}
