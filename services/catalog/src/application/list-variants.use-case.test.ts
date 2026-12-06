import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildPaginatedPage } from "@platform/repository";
import { ValidationError } from "@platform/utils";
import type { VariantListQuery, VariantListReader } from "../domain/variant-list-reader";
import { fid, TENANT_A } from "../testing/catalog-fixtures";
import { ListVariants } from "./list-variants.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

function harness() {
  const listVariants = vi.fn((_query: VariantListQuery, _tenantId: string) =>
    Promise.resolve(buildPaginatedPage([], 50, () => "")),
  );
  const reader: VariantListReader = { listVariants };
  return { useCase: new ListVariants({ variants: reader }), listVariants };
}

describe("ListVariants", () => {
  it("defaults first to 50 and clamps 1..100", async () => {
    const h = harness();
    await h.useCase.execute({ tenantId: TENANT_A });
    await h.useCase.execute({ tenantId: TENANT_A, first: 0 });
    await h.useCase.execute({ tenantId: TENANT_A, first: 500 });
    await h.useCase.execute({ tenantId: TENANT_A, first: 7 });
    expect(h.listVariants.mock.calls.map(([query]) => query.first)).toEqual([50, 1, 100, 7]);
  });

  it("after that is not a UUID → ValidationError field after (422)", async () => {
    const h = harness();
    const result = await h.useCase.execute({ tenantId: TENANT_A, after: "not-a-uuid" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("VALIDATION");
    expect(result.error).toBeInstanceOf(ValidationError);
    expect((result.error as ValidationError).fields.map((f) => f.field)).toEqual(["after"]);
    expect(h.listVariants).not.toHaveBeenCalled();
  });

  it("delegates query, tracked and tenantId to the reader", async () => {
    const h = harness();
    const result = await h.useCase.execute({
      tenantId: TENANT_A,
      query: "  blue  ",
      tracked: true,
      after: fid(0x20),
      first: 10,
    });
    expect(result.ok).toBe(true);
    expect(h.listVariants).toHaveBeenCalledTimes(1);
    expect(h.listVariants).toHaveBeenCalledWith(
      { first: 10, query: "blue", tracked: true, after: fid(0x20) },
      TENANT_A,
    );
  });

  it("omits blank query, absent tracked and absent after instead of passing undefined keys", async () => {
    const h = harness();
    await h.useCase.execute({ tenantId: TENANT_A, query: "   " });
    expect(h.listVariants.mock.calls[0]?.[0]).toEqual({ first: 50 });
  });
});
