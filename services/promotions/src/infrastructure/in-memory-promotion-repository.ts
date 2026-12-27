import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import { ConcurrencyError } from "@platform/utils";
import type { Promotion } from "../domain/promotion";
import type { AdminPromotionQuery, PromotionRepository } from "../domain/promotion-repository";
import { PromotionMapper, promotionRowFromRecord } from "./promotion.mapper";

/** The same way back as for a database record. */
const toDomain = (stored: ReturnType<typeof PromotionMapper.toRow>): Promotion =>
  PromotionMapper.toDomain(promotionRowFromRecord(stored));

/** ADR-0014 (WP-10, T10.3): per-tenant bucket, so every store is keyed by `(tenantId, id)`. */
function bucketFor<T>(store: Map<string, Map<string, T>>, tenantId: string): Map<string, T> {
  let bucket = store.get(tenantId);
  if (bucket === undefined) {
    bucket = new Map();
    store.set(tenantId, bucket);
  }
  return bucket;
}

export interface InMemoryPromotionRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
}

type StoredPromotion = ReturnType<typeof PromotionMapper.toRow>;

/**
 * In-memory `PromotionRepository`. Like the database it keeps a row, not the aggregate: each read is
 * a new object at the stored version, and a save from an older version is refused.
 */
export class InMemoryPromotionRepository implements PromotionRepository {
  private readonly store = new Map<string, Map<string, StoredPromotion>>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryPromotionRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(promotion: Promotion, tenantId: string, tx?: unknown): Promise<void> {
    const bucket = bucketFor(this.store, tenantId);
    const id = promotion.id.toString();
    if ((bucket.get(id)?.version ?? 0) !== promotion.version) {
      throw new ConcurrencyError(
        `Promotion ${id} was modified concurrently (expected version ${promotion.version})`,
      );
    }
    bucket.set(id, {
      ...PromotionMapper.toRow(promotion, tenantId),
      version: promotion.version + 1,
    });
    await this.outbox.write(promotion.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  async findById(id: string, tenantId: string): Promise<Promotion | null> {
    const stored = bucketFor(this.store, tenantId).get(id);
    return stored === undefined ? null : toDomain(stored);
  }

  private all(tenantId: string): Promotion[] {
    return [...bucketFor(this.store, tenantId).values()].map(toDomain);
  }

  async findActive(tenantId: string): Promise<readonly Promotion[]> {
    return this.all(tenantId).filter((promotion) => promotion.status.value === "active");
  }

  /** Sorting by id is required: the cursor is the id, so unsorted iteration would skip rows. */
  async list(page: CursorPage, tenantId: string): Promise<Paginated<Promotion>> {
    const all = this.all(tenantId).sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
    const after = page.after !== undefined ? decodeCursor(page.after) : undefined;
    const start = after === undefined ? 0 : all.findIndex((x) => x.id.toString() > after);
    const limit = normalizePageSize(page.first);
    const window = start < 0 ? [] : all.slice(start, start + limit + 1);
    return buildPaginatedPage(window, limit, (x) => x.id.toString());
  }

  async findActiveAutomatic(tenantId: string): Promise<readonly Promotion[]> {
    return this.all(tenantId).filter(
      (p) => p.status.value === "active" && p.method === "automatic",
    );
  }

  async listForAdmin(query: AdminPromotionQuery, tenantId: string): Promise<Paginated<Promotion>> {
    const search = query.search?.trim().toLowerCase();
    const all = this.all(tenantId)
      .filter((p) => p.viewAt(query.now) !== "archived")
      .filter((p) => query.view === "all" || p.viewAt(query.now) === query.view)
      .filter(
        (p) =>
          search === undefined ||
          search === "" ||
          p.name.toLowerCase().includes(search) ||
          (query.alsoIds ?? []).includes(p.id.toString()),
      )
      .sort((a, b) => b.id.toString().localeCompare(a.id.toString()));
    const after = query.after !== undefined ? decodeCursor(query.after) : undefined;
    const start = after === undefined ? 0 : all.findIndex((p) => p.id.toString() < after);
    const limit = normalizePageSize(query.first);
    const window = start < 0 ? [] : all.slice(start, start + limit + 1);
    return buildPaginatedPage(window, limit, (p) => p.id.toString());
  }
}
