import type { UseCase } from "@platform/application";
import type { CursorPage, Paginated } from "@platform/types";
import { err, ok, type Result } from "@platform/types";
import { ValidationError, type DomainError } from "@platform/utils";
import type { Product } from "../domain/product";
import type { ProductListQueryReader, ProductListSort } from "../domain/product-list-query-reader";
import type { ProductRepository } from "../domain/product-repository";
import type { PublishStateValue } from "../domain/value-objects/publish-state";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ListProductsInput extends CursorPage {
  readonly query?: string;
  /** ADR-0014: the caller's verified tenant — never accepted from an unauthenticated source. */
  readonly tenantId: string;
  /**
   * Wave 3a-2 T4 — the Products page's explicit filters and sort. Any of these present ⇒ the filtered, explicitly
   * sorted listing (`ProductListQueryReader`; `after` must then be a product UUID, `sort` defaults to
   * `created_desc`). None present ⇒ the existing `list`/`search`, byte-for-byte as before (public catalog, pickers).
   */
  readonly status?: PublishStateValue;
  readonly brandId?: string;
  readonly productType?: string;
  readonly tag?: string;
  readonly sort?: ProductListSort;
}

export interface ListProductsDeps {
  readonly products: ProductRepository;
  /** Present in every real composition; optional so the many direct constructions in tests need no change. */
  readonly query?: ProductListQueryReader;
}

/**
 * Cursor-paginated product listing; delegates to `search` when a text `query` is given. A
 * case-insensitive substring stopgap (Sprint 7.0 §13) — the real ranked search projection is the
 * Search context's job (ADR-0020), not a competitor built here.
 */
export class ListProducts implements UseCase<ListProductsInput, Paginated<Product>, DomainError> {
  private readonly deps: ListProductsDeps;

  constructor(deps: ListProductsDeps) {
    this.deps = deps;
  }

  async execute(input: ListProductsInput): Promise<Result<Paginated<Product>, DomainError>> {
    const { query, tenantId, status, brandId, productType, tag, sort, ...page } = input;
    const explicit =
      status !== undefined ||
      brandId !== undefined ||
      productType !== undefined ||
      tag !== undefined ||
      sort !== undefined;

    if (!explicit) {
      return ok(
        query !== undefined
          ? await this.deps.products.search(query, page, tenantId)
          : await this.deps.products.list(page, tenantId),
      );
    }

    if (this.deps.query === undefined) {
      throw new Error(
        "ListProducts: filters or a sort were requested but no ProductListQueryReader is wired.",
      );
    }
    if (page.after !== undefined && !UUID_PATTERN.test(page.after)) {
      return err(
        new ValidationError("Invalid cursor", [
          { field: "after", message: "must be a product id" },
        ]),
      );
    }
    return ok(
      await this.deps.query.listFiltered(
        {
          ...(query !== undefined ? { query } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(brandId !== undefined ? { brandId } : {}),
          ...(productType !== undefined ? { productType } : {}),
          ...(tag !== undefined ? { tag } : {}),
          sort: sort ?? "created_desc",
        },
        page,
        tenantId,
      ),
    );
  }
}
