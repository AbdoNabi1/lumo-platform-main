import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { AccessControl } from "@platform/contracts";
import { RoleTableAccessControl } from "@platform/auth";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createInventoryHttpHarness,
  type InventoryHttpHarness,
} from "./testing/inventory-http-harness";

/**
 * Wave 3a-2 / T4-C — `GET /products` through the REAL stack: the stock summary (guarded by `inventory:read`), the
 * explicit filters/sort and the unchanged default. Two harnesses: the real role table, and a custom `AccessControl`
 * that grants `products:*` only (a principal that may read products but not inventory).
 */
const productsOnly: AccessControl = {
  authorize: (_principal, permission) => Promise.resolve(permission.startsWith("products:")),
};
const roleTable = new RoleTableAccessControl();

let h: InventoryHttpHarness;
let productsOnlyHarness: InventoryHttpHarness;
let seq = 0;
const nextTenant = (): string => `t-pl-${(seq += 1)}`;

beforeAll(async () => {
  h = createInventoryHttpHarness({
    serializer: new InMemoryEventSerializer(),
    accessControl: roleTable,
  });
  productsOnlyHarness = createInventoryHttpHarness({
    serializer: new InMemoryEventSerializer(),
    accessControl: productsOnly,
  });
  await h.start();
  await productsOnlyHarness.start();
});
afterAll(async () => {
  await h.stop();
  await productsOnlyHarness.stop();
});
beforeEach(() => {
  expect.hasAssertions();
});

interface ListItem {
  id: string;
  name: string;
  status: string;
  brandId: string | null;
  productType: string | null;
  tags: string[];
  trackedVariantCount: number | null;
  stockAvailable: number | null;
}
interface ListBody {
  items: ListItem[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

async function list(
  harness: InventoryHttpHarness,
  tenant: string,
  query = "",
  token = "admin-token",
) {
  const res = await harness.get(`/products${query}`, tenant, token);
  return { res, body: res.json() as ListBody };
}

describe("GET /products stock summary (T4-C)", () => {
  it("products:read + inventory:read → trackedVariantCount and stockAvailable numbers", async () => {
    const tenant = nextTenant();
    const stocked = await h.createProduct(tenant, 2);
    const empty = await h.createProduct(tenant, 1);
    const untracked = await h.createProduct(tenant, 1, false);
    const warehouseId = await h.registerLocation(tenant);
    const closed = await h.registerLocation(tenant);
    for (const [variantId, location, quantity] of [
      [stocked.variantIds[0], warehouseId, 12],
      [stocked.variantIds[1], warehouseId, 3],
      [stocked.variantIds[0], closed, 40],
    ] as const) {
      const res = await h.post(
        "/inventory/receive",
        { productId: stocked.productId, variantId, warehouseId: location, quantity },
        tenant,
      );
      expect(res.statusCode).toBe(200);
    }
    await h.deactivateLocation(tenant, closed);
    const { res, body } = await list(h, tenant, "?sort=created_asc");
    expect(res.statusCode).toBe(200);
    const byId = new Map(body.items.map((item) => [item.id, item]));
    expect(byId.get(stocked.productId)).toMatchObject({
      trackedVariantCount: 2,
      stockAvailable: 15,
    });
    expect(byId.get(empty.productId)).toMatchObject({ trackedVariantCount: 1, stockAvailable: 0 });
    expect(byId.get(untracked.productId)).toMatchObject({
      trackedVariantCount: 0,
      stockAvailable: null,
    });
  });

  it("products:read without inventory:read (custom AccessControl) → both null, never 0, and no deny audit row", async () => {
    const tenant = nextTenant();
    const fixture = await productsOnlyHarness.createProduct(tenant, 1);
    const before = productsOnlyHarness.auditTrail.snapshot().length;
    const { res, body } = await list(productsOnlyHarness, tenant);
    expect(res.statusCode).toBe(200);
    expect(body.items.map((item) => item.id)).toEqual([fixture.productId]);
    expect(body.items[0]?.trackedVariantCount).toBeNull();
    expect(body.items[0]?.stockAvailable).toBeNull();
    const added = productsOnlyHarness.auditTrail.snapshot().slice(before);
    expect(added.filter((event) => event.permission === "inventory:read")).toEqual([]);
    expect(added.filter((event) => event.decision === "deny")).toEqual([]);
  });

  it("unknown role → refused by the guard, never a page of zeros", async () => {
    const tenant = nextTenant();
    await h.createProduct(tenant, 1);
    const { res, body } = await list(h, tenant, "", "unknown-role-token");
    expect(res.statusCode).toBe(403);
    expect(JSON.stringify(body)).not.toMatch(/stockAvailable/);
  });

  it("viewer (products:read and inventory:read) sees the numbers, operator too", async () => {
    const tenant = nextTenant();
    await h.createProduct(tenant, 1);
    for (const token of ["viewer-token", "operator-token"]) {
      const { res, body } = await list(h, tenant, "", token);
      expect(res.statusCode).toBe(200);
      expect(body.items[0]?.stockAvailable).toBe(0);
    }
  });
});

describe("GET /products filters, sort and cursor (T4-C)", () => {
  it("status/brandId/productType/tag/sort map to the reader; invalid status or sort → 422", async () => {
    const tenant = nextTenant();
    const mug = await h.createProduct(tenant, 1, true, { productType: "Mug", tags: ["sale"] });
    const plate = await h.createProduct(tenant, 1, true, {
      productType: "Plate",
      tags: ["winter"],
    });
    const brand = await h.post("/brands", { name: "Acme", slug: "acme" }, tenant);
    expect(brand.statusCode).toBe(201);
    const brandId = brand.json<{ id?: string; brandId?: string }>();
    const resolvedBrand = brandId.id ?? brandId.brandId;
    expect(resolvedBrand).toBeDefined();
    expect(
      (await h.post(`/products/${plate.productId}/brand`, { brandId: resolvedBrand }, tenant))
        .statusCode,
    ).toBe(200);

    const ids = async (query: string) =>
      (await list(h, tenant, query)).body.items.map((item) => item.id);
    expect(await ids("?status=draft&sort=created_asc")).toEqual([mug.productId, plate.productId]);
    expect(await ids("?status=published")).toEqual([]);
    expect(await ids("?productType=mug")).toEqual([mug.productId]);
    expect(await ids("?tag=winter")).toEqual([plate.productId]);
    expect(await ids(`?brandId=${resolvedBrand}`)).toEqual([plate.productId]);
    expect(await ids("?query=harness&tag=sale")).toEqual([mug.productId]);

    for (const bad of [
      "?status=bogus",
      "?sort=newest",
      "?brandId=not-a-uuid",
      "?tag=",
      "?productType=",
    ]) {
      expect((await h.get(`/products${bad}`, tenant)).statusCode, bad).toBe(422);
    }
  });

  it("after not a UUID with sort → 422; without any explicit field → unchanged", async () => {
    const tenant = nextTenant();
    await h.createProduct(tenant, 1);
    expect((await h.get("/products?sort=created_desc&after=abc", tenant)).statusCode).toBe(422);
    expect((await h.get("/products?status=draft&after=abc", tenant)).statusCode).toBe(422);
    // the unsorted path accepts any opaque cursor exactly as before
    expect((await h.get("/products?after=abc", tenant)).statusCode).toBe(200);
    // a well-formed id of no product is a boundary on the explicit path
    expect(
      (
        await h.get(
          "/products?sort=created_desc&after=00000000-0000-4000-8000-0000000fffff",
          tenant,
        )
      ).statusCode,
    ).toBe(200);
  });

  it("default GET /products (no params) is oldest-first exactly as before (pickers unaffected)", async () => {
    const tenant = nextTenant();
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) created.push((await h.createProduct(tenant, 1)).productId);
    const { body } = await list(h, tenant);
    expect(body.items.map((item) => item.id)).toEqual(created);
    const asc = await list(h, tenant, "?sort=created_asc");
    expect(asc.body.items.map((item) => item.id)).toEqual(created);
  });

  it("created_desc through HTTP pages with disjoint results", async () => {
    const tenant = nextTenant();
    const created: string[] = [];
    for (let i = 0; i < 7; i += 1) created.push((await h.createProduct(tenant, 1)).productId);
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 5; i += 1) {
      const { res, body } = await list(
        h,
        tenant,
        `?sort=created_desc&first=3${after === null ? "" : `&after=${after}`}`,
      );
      expect(res.statusCode).toBe(200);
      seen.push(...body.items.map((item) => item.id));
      if (!body.pageInfo.hasNextPage) break;
      after = body.pageInfo.endCursor;
    }
    expect(seen).toEqual([...created].reverse());
    expect(new Set(seen).size).toBe(7);
  });

  it("list item exposes brandId, productType, tags and no updatedAt", async () => {
    const tenant = nextTenant();
    await h.createProduct(tenant, 1, true, { productType: "Mug", tags: ["sale", "summer"] });
    const { body, res } = await list(h, tenant);
    expect(body.items[0]).toMatchObject({
      brandId: null,
      productType: "Mug",
      tags: ["sale", "summer"],
    });
    expect(res.body).not.toContain("updatedAt");
    expect(Object.keys(body.items[0]!).sort()).toEqual(
      [
        "brandId",
        "currency",
        "featuredImage",
        "id",
        "name",
        "priceAmountMinor",
        "productType",
        "sku",
        "slug",
        "status",
        "stockAvailable",
        "tags",
        "trackedVariantCount",
        "variantCount",
      ].sort(),
    );
  });

  it("archived appears on All and under status=archived only", async () => {
    const tenant = nextTenant();
    const live = await h.createProduct(tenant, 1);
    const old = await h.createProduct(tenant, 1);
    expect((await h.post(`/products/${old.productId}/archive`, undefined, tenant)).statusCode).toBe(
      200,
    );
    const ids = async (query: string) =>
      (await list(h, tenant, query)).body.items.map((item) => item.id);
    expect(await ids("")).toEqual([live.productId, old.productId]);
    expect(await ids("?sort=created_asc")).toEqual([live.productId, old.productId]);
    expect(await ids("?status=archived")).toEqual([old.productId]);
    expect(await ids("?status=draft")).toEqual([live.productId]);
    expect(await ids("?status=published")).toEqual([]);
  });

  it("tenant isolation: another tenant lists none and sees no stock", async () => {
    const [t1, t2] = [nextTenant(), nextTenant()];
    await h.createProduct(t1, 1);
    expect((await list(h, t1)).body.items).toHaveLength(1);
    expect((await list(h, t2, "?sort=created_desc")).body.items).toEqual([]);
  });
});
