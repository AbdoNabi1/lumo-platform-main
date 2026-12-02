import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildPaginatedPage } from "@platform/repository";
import type { Paginated } from "@platform/types";
import { ValidationError } from "@platform/utils";
import type { Product } from "../domain/product";
import type { ProductRepository } from "../domain/product-repository";
import type {
  ProductListFilter,
  ProductListQueryReader,
} from "../domain/product-list-query-reader";
import { fid, TENANT_A } from "../testing/catalog-fixtures";
import { ListProducts } from "./list-products.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const empty = (): Paginated<Product> => buildPaginatedPage<Product>([], 50, () => "");

function harness(withQuery = true) {
  const list = vi.fn((..._args: unknown[]) => Promise.resolve(empty()));
  const search = vi.fn((..._args: unknown[]) => Promise.resolve(empty()));
  const listFiltered = vi.fn((_filter: ProductListFilter, _page: unknown, _tenantId: string) =>
    Promise.resolve(empty()),
  );
  const products = { list, search } as unknown as ProductRepository;
  const query: ProductListQueryReader = { listFiltered };
  const useCase = new ListProducts({ products, ...(withQuery ? { query } : {}) });
  return { useCase, list, search, listFiltered };
}

describe("ListProducts explicit filters (T4)", () => {
  it("no explicit field → the existing list/search path (unchanged public/picker behaviour)", async () => {
    const h = harness();
    await h.useCase.execute({ tenantId: TENANT_A, first: 10, after: "any-opaque-string" });
    await h.useCase.execute({ tenantId: TENANT_A, query: "mug" });
    expect(h.list).toHaveBeenCalledTimes(1);
    expect(h.list.mock.calls[0]).toEqual([{ first: 10, after: "any-opaque-string" }, TENANT_A]);
    expect(h.search).toHaveBeenCalledTimes(1);
    expect(h.search.mock.calls[0]).toEqual(["mug", {}, TENANT_A]);
    expect(h.listFiltered).not.toHaveBeenCalled();
  });

  it("any of status, brandId, productType, tag, sort → ProductListQueryReader with sort defaulting to created_desc", async () => {
    const h = harness();
    const cases: Partial<Parameters<ListProducts["execute"]>[0]>[] = [
      { status: "draft" },
      { brandId: fid(0xb1) },
      { productType: "Mug" },
      { tag: "sale" },
      { sort: "created_asc" },
    ];
    for (const extra of cases) {
      const result = await h.useCase.execute({ tenantId: TENANT_A, first: 5, ...extra });
      expect(result.ok).toBe(true);
    }
    expect(h.list).not.toHaveBeenCalled();
    expect(h.search).not.toHaveBeenCalled();
    expect(h.listFiltered).toHaveBeenCalledTimes(5);
    expect(h.listFiltered.mock.calls.map(([filter]) => filter.sort)).toEqual([
      "created_desc",
      "created_desc",
      "created_desc",
      "created_desc",
      "created_asc",
    ]);
    expect(h.listFiltered.mock.calls[0]).toEqual([
      { status: "draft", sort: "created_desc" },
      { first: 5 },
      TENANT_A,
    ]);
  });

  it("the free-text query joins the explicit filter instead of switching to search", async () => {
    const h = harness();
    await h.useCase.execute({ tenantId: TENANT_A, query: "mug", status: "published" });
    expect(h.search).not.toHaveBeenCalled();
    expect(h.listFiltered.mock.calls[0]?.[0]).toEqual({
      query: "mug",
      status: "published",
      sort: "created_desc",
    });
  });

  it("after not a UUID on the explicit path → 422; the unsorted path accepts any string as today", async () => {
    const h = harness();
    const refused = await h.useCase.execute({
      tenantId: TENANT_A,
      sort: "created_desc",
      after: "abc",
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error).toBeInstanceOf(ValidationError);
    expect((refused.error as ValidationError).fields.map((f) => f.field)).toEqual(["after"]);
    expect(h.listFiltered).not.toHaveBeenCalled();

    const accepted = await h.useCase.execute({
      tenantId: TENANT_A,
      status: "draft",
      after: fid(0x20),
    });
    expect(accepted.ok).toBe(true);
    expect(h.listFiltered.mock.calls[0]?.[1]).toEqual({ after: fid(0x20) });

    const legacy = await h.useCase.execute({ tenantId: TENANT_A, after: "abc" });
    expect(legacy.ok).toBe(true);
    expect(h.list).toHaveBeenCalledTimes(1);
  });

  it("explicit path without a wired reader throws a programmer error", async () => {
    const h = harness(false);
    await expect(h.useCase.execute({ tenantId: TENANT_A, status: "draft" })).rejects.toThrow(
      /ProductListQueryReader/,
    );
    // the default path still works without it
    expect((await h.useCase.execute({ tenantId: TENANT_A })).ok).toBe(true);
  });
});
