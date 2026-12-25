import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { logger } from "@platform/utils";
import type * as InventoryModule from "@platform/inventory";
import type { WiredInventory } from "@platform/inventory";
import type * as MediaModule from "@platform/media";
import type { ObjectStoragePort } from "@platform/media";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActorLabelReader } from "../interfaces/actor-label-reader";
import type { OrderNumberReader } from "../interfaces/order-number-reader";
import {
  createInventoryHttpHarness,
  NOW,
  STAFF_IDS,
  type InventoryHttpHarness,
} from "./testing/inventory-http-harness";

/** The REAL wirings, passed through unchanged and remembered so tests can write legacy rows and spy on the image read. */
const wiring = vi.hoisted(() => ({
  inventory: undefined as unknown as WiredInventory,
  images: undefined as unknown as { execute: (input: unknown) => Promise<unknown> },
}));
vi.mock("@platform/inventory", async (importOriginal) => {
  const actual = await importOriginal<typeof InventoryModule>();
  return {
    ...actual,
    wireInventory: (deps: Parameters<typeof actual.wireInventory>[0]) => {
      wiring.inventory = actual.wireInventory(deps);
      return wiring.inventory;
    },
  };
});
vi.mock("@platform/media", async (importOriginal) => {
  const actual = await importOriginal<typeof MediaModule>();
  return {
    ...actual,
    wireMediaLibrary: (deps: Parameters<typeof actual.wireMediaLibrary>[0]) => {
      const wired = actual.wireMediaLibrary(deps);
      wiring.images = wired.images as unknown as typeof wiring.images;
      return wired;
    },
  };
});

/**
 * Wave 3a-2 / T3-C — `GET /inventory/levels` and `GET /inventory/adjustments` through the REAL stack: zod, real
 * `RoleTableAccessControl` with admin/operator/viewer/unknown-role tokens, the catalog-backed variant source, the
 * inventory read use cases over their in-memory stores, the batched image read and the batched actor-label reader.
 * Each test uses its own tenant so the shared in-memory stores never mix fixtures.
 */
const NAMES: Readonly<Record<string, string>> = {
  [STAFF_IDS.admin]: "Amira",
  [STAFF_IDS.operator]: "Omar",
};
const labelCalls: { tenantId: string; ids: readonly string[] }[] = [];
let labelReaderFails: string | null = null;
const actorLabelReader: ActorLabelReader = {
  labels: (tenantId, ids) => {
    labelCalls.push({ tenantId, ids });
    if (labelReaderFails !== null) return Promise.reject(new Error(labelReaderFails));
    return Promise.resolve(
      new Map(ids.flatMap((id) => (NAMES[id] === undefined ? [] : [[id, NAMES[id]] as const]))),
    );
  },
};

/** Scripted `orders.orders`: tenant → order id → number. The real reader is tenant-scoped, so is this one. */
const ORDERS: Record<string, Record<string, string>> = {};
const orderCalls: { tenantId: string; ids: readonly string[] }[] = [];
let orderReaderFails = false;
const orderNumberReader: OrderNumberReader = {
  numbers: (tenantId, ids) => {
    orderCalls.push({ tenantId, ids });
    if (orderReaderFails) return Promise.reject(new Error("orders unavailable"));
    const own = ORDERS[tenantId] ?? {};
    return Promise.resolve(
      new Map(ids.flatMap((id) => (own[id] === undefined ? [] : [[id, own[id]] as const]))),
    );
  },
};

const storage: ObjectStoragePort = {
  persistent: true,
  exists: async () => true,
  getDownloadUrl: async (key) => `https://signed.example/${key}`,
  put: async () => undefined,
};

let clockNow = NOW.getTime();
const advance = (ms = 1000): void => {
  clockNow += ms;
};

let h: InventoryHttpHarness;
let tenantCounter = 0;
const nextTenant = (): string => `t-read-${(tenantCounter += 1)}`;

beforeAll(async () => {
  h = createInventoryHttpHarness({
    serializer: new InMemoryEventSerializer(),
    actorLabelReader,
    orderNumberReader,
    objectStorage: storage,
    publicMediaBaseUrl: "https://cdn.example.test/media",
    clock: () => new Date(clockNow),
  });
  await h.start();
});
afterAll(async () => {
  await h.stop();
});
beforeEach(() => {
  expect.hasAssertions();
  labelCalls.length = 0;
  orderCalls.length = 0;
  orderReaderFails = false;
  labelReaderFails = null;
});

interface LevelsBody {
  items: {
    productId: string;
    variantId: string;
    imageUrl: string | null;
    tracksInventory: boolean;
    levels: {
      itemId: string;
      warehouseId: string;
      onHand: number;
      reserved: number;
      available: number;
    }[];
    totals: { onHand: number; reserved: number; available: number } | null;
  }[];
  unassignedLevels: { itemId: string; productId: string; warehouseId: string; onHand: number }[];
  locations: { id: string; name: string; status: string }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

async function levels(tenant: string, query = "", token = "admin-token") {
  const res = await h.get(`/inventory/levels${query}`, tenant, token);
  return { res, body: res.json() as LevelsBody };
}

describe("GET /inventory/levels", () => {
  it("viewer 200, operator 200, admin 200, no-permission 403, no token 401", async () => {
    const tenant = nextTenant();
    for (const token of ["viewer-token", "operator-token", "admin-token"]) {
      expect((await h.get("/inventory/levels", tenant, token)).statusCode).toBe(200);
    }
    expect((await h.get("/inventory/levels", tenant, "unknown-role-token")).statusCode).toBe(403);
    expect((await h.get("/inventory/levels", tenant, "expired-token")).statusCode).toBe(401);
  });

  it("first=101, after not a UUID, tracked=maybe → 422", async () => {
    const tenant = nextTenant();
    for (const query of ["?first=101", "?first=0", "?after=nope", "?tracked=maybe", "?query="]) {
      expect((await h.get(`/inventory/levels${query}`, tenant)).statusCode, query).toBe(422);
    }
    // a well-formed cursor of no variant is simply a boundary
    expect(
      (await h.get("/inventory/levels?after=00000000-0000-4000-8000-0000000000ff", tenant))
        .statusCode,
    ).toBe(200);
  });

  it("3 pages through HTTP with no overlap", async () => {
    const tenant = nextTenant();
    const seen: string[] = [];
    for (let p = 0; p < 40; p += 1) {
      const fixture = await h.createProduct(tenant, 3);
      seen.push(...fixture.variantIds);
    }
    const pages: LevelsBody[] = [];
    let after: string | null = null;
    for (let i = 0; i < 4; i += 1) {
      const { res, body } = await levels(
        tenant,
        `?first=50${after === null ? "" : `&after=${after}`}`,
      );
      expect(res.statusCode).toBe(200);
      pages.push(body);
      if (!body.pageInfo.hasNextPage) break;
      after = body.pageInfo.endCursor;
    }
    expect(pages.map((page) => page.items.length)).toEqual([50, 50, 20]);
    const all = pages.flatMap((page) => page.items.map((row) => row.variantId));
    expect(new Set(all).size).toBe(120);
    expect([...all].sort()).toEqual([...seen].sort());
    expect(all).toEqual([...all].sort());
  });

  it("locations include inactive ones with status; totals sum only active locations", async () => {
    const tenant = nextTenant();
    const { productId, variantIds } = await h.createProduct(tenant, 1);
    const variantId = variantIds[0]!;
    const active = await h.registerLocation(tenant);
    const closed = await h.registerLocation(tenant);
    for (const warehouseId of [active, closed]) {
      expect(
        (
          await h.post(
            "/inventory/receive",
            { productId, variantId, warehouseId, quantity: 5 },
            tenant,
          )
        ).statusCode,
      ).toBe(200);
    }
    await h.deactivateLocation(tenant, closed);
    const { body } = await levels(tenant);
    expect(Object.fromEntries(body.locations.map((l) => [l.id, l.status]))).toEqual({
      [active]: "active",
      [closed]: "inactive",
    });
    expect(body.items[0]?.levels).toHaveLength(2);
    expect(body.items[0]?.totals).toEqual({ onHand: 5, reserved: 0, available: 5 });
  });

  it("unassignedLevels shape and once-per-page itemId; a multi-variant product with only a null row: variant edit via POST leaves it unchanged and the unassigned line still shows once", async () => {
    const tenant = nextTenant();
    const { productId, variantIds } = await h.createProduct(tenant, 2);
    const warehouseId = await h.registerLocation(tenant);
    // a legacy product-level row, as written before variants were tracked (internal caller: no variant, no actor)
    const legacy = await wiring.inventory.inventory.receive({
      tenantId: tenant,
      productId,
      warehouseId,
      quantity: 8,
    });
    expect(legacy.status).toBe(200);

    const before = await levels(tenant);
    expect(before.body.items).toHaveLength(2);
    for (const row of before.body.items) {
      expect(row.levels).toEqual([]);
      expect(row.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
    }
    expect(before.body.unassignedLevels).toHaveLength(1);
    expect(before.body.unassignedLevels[0]).toEqual({
      itemId: expect.any(String),
      productId,
      warehouseId,
      onHand: 8,
      reserved: 0,
      available: 8,
    });
    const legacyItemId = before.body.unassignedLevels[0]!.itemId;

    const edit = await h.post(
      "/inventory/adjust",
      { productId, variantId: variantIds[0], warehouseId, available: 3 },
      tenant,
    );
    expect(edit.statusCode).toBe(200);
    const after = await levels(tenant);
    const edited = after.body.items.find((row) => row.variantId === variantIds[0]);
    expect(edited?.totals).toEqual({ onHand: 3, reserved: 0, available: 3 });
    expect(after.body.items.find((row) => row.variantId === variantIds[1])?.levels).toEqual([]);
    expect(after.body.unassignedLevels).toEqual(before.body.unassignedLevels);
    expect(after.body.unassignedLevels[0]?.itemId).toBe(legacyItemId);
    expect(after.body.unassignedLevels[0]?.onHand).toBe(8);

    // the same physical row appears once, even when the page is queried per variant
    const narrowed = await levels(tenant, `?first=1`);
    expect(narrowed.body.unassignedLevels).toHaveLength(1);
  });

  it("imageUrl resolved with exactly ONE admin.mediaImages call; media failure → imageUrl null with 200", async () => {
    const tenant = nextTenant();
    const a = await h.createProduct(tenant, 1);
    const b = await h.createProduct(tenant, 1);
    const asset = await h.uploadImage(tenant);
    expect(
      (await h.post(`/products/${a.productId}/media`, { assetId: asset }, tenant)).statusCode,
    ).toBe(201);
    expect(
      (await h.post(`/products/${b.productId}/media`, { assetId: asset }, tenant)).statusCode,
    ).toBe(201);

    const spy = vi.spyOn(wiring.images, "execute");
    try {
      const { res, body } = await levels(tenant);
      expect(res.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      for (const row of body.items)
        expect(row.imageUrl).toMatch(/^https:\/\/cdn\.example\.test\/media\//);

      spy.mockClear();
      spy.mockRejectedValueOnce(new Error("media is down"));
      const degraded = await levels(tenant);
      expect(degraded.res.statusCode).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(degraded.body.items).toHaveLength(2);
      for (const row of degraded.body.items) expect(row.imageUrl).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("tenant t-2 sees none of t-1's rows", async () => {
    const [t1, t2] = [nextTenant(), nextTenant()];
    const { productId, variantIds } = await h.createProduct(t1, 1);
    const warehouseId = await h.registerLocation(t1);
    await h.post(
      "/inventory/receive",
      { productId, variantId: variantIds[0], warehouseId, quantity: 4 },
      t1,
    );
    const mine = await levels(t1);
    expect(mine.body.items[0]?.totals?.onHand).toBe(4);
    const theirs = await levels(t2);
    expect(theirs.body.items).toEqual([]);
    expect(theirs.body.locations).toEqual([]);
    expect(theirs.body.unassignedLevels).toEqual([]);
    // another tenant's location id is not a known location here
    expect((await h.get(`/inventory/levels?warehouseId=${warehouseId}`, t2)).statusCode).toBe(404);
  });

  it("untracked variants have no levels and null totals; tracked=true hides them", async () => {
    const tenant = nextTenant();
    const tracked = await h.createProduct(tenant, 1);
    const untracked = await h.createProduct(tenant, 1, false);
    const all = await levels(tenant);
    const byVariant = new Map(all.body.items.map((row) => [row.variantId, row]));
    expect(byVariant.get(untracked.variantIds[0]!)).toMatchObject({
      tracksInventory: false,
      levels: [],
      totals: null,
    });
    expect(byVariant.get(tracked.variantIds[0]!)?.totals).toEqual({
      onHand: 0,
      reserved: 0,
      available: 0,
    });
    const onlyTracked = await levels(tenant, "?tracked=true");
    expect(onlyTracked.body.items.map((row) => row.variantId)).toEqual(tracked.variantIds);
    const onlyUntracked = await levels(tenant, "?tracked=false");
    expect(onlyUntracked.body.items.map((row) => row.variantId)).toEqual(untracked.variantIds);
  });

  it("exact key set of VariantStockRowDto and StockLevelsResponseDto (no candidates, no ids of the catalog internals)", async () => {
    const tenant = nextTenant();
    const { productId, variantIds } = await h.createProduct(tenant, 1);
    const warehouseId = await h.registerLocation(tenant);
    await h.post(
      "/inventory/receive",
      { productId, variantId: variantIds[0], warehouseId, quantity: 2 },
      tenant,
    );
    const { body } = await levels(tenant);
    expect(Object.keys(body).sort()).toEqual([
      "items",
      "locations",
      "pageInfo",
      "unassignedLevels",
    ]);
    expect(Object.keys(body.items[0]!).sort()).toEqual(
      [
        "imageUrl",
        "inventoryPolicy",
        "levels",
        "productId",
        "productStatus",
        "productTitle",
        "sku",
        "totals",
        "tracksInventory",
        "variantId",
        "variantTitle",
      ].sort(),
    );
    expect(Object.keys(body.items[0]!.levels[0]!).sort()).toEqual(
      ["available", "itemId", "onHand", "reserved", "warehouseId"].sort(),
    );
    expect(Object.keys(body.locations[0]!).sort()).toEqual(["id", "name", "status"]);
    expect(Object.keys(body.pageInfo).sort()).toEqual(["endCursor", "hasNextPage"]);
  });
});

interface HistoryBody {
  items: Record<string, unknown>[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
async function history(tenant: string, query = "", token = "admin-token") {
  const res = await h.get(`/inventory/adjustments${query}`, tenant, token);
  return { res, body: res.json() as HistoryBody };
}

describe("GET /inventory/adjustments", () => {
  async function stockedProduct(tenant: string, variantCount = 1) {
    const fixture = await h.createProduct(tenant, variantCount);
    const warehouseId = await h.registerLocation(tenant);
    return { ...fixture, warehouseId };
  }

  it("all three roles 200; unknown role 403; no token 401", async () => {
    const tenant = nextTenant();
    for (const token of ["viewer-token", "operator-token", "admin-token"]) {
      expect((await h.get("/inventory/adjustments", tenant, token)).statusCode).toBe(200);
    }
    expect((await h.get("/inventory/adjustments", tenant, "unknown-role-token")).statusCode).toBe(
      403,
    );
    expect((await h.get("/inventory/adjustments", tenant, "expired-token")).statusCode).toBe(401);
  });

  it("actorLabel from display name; unknown actor → null; ONE ActorLabelReader.labels call per page (spy)", async () => {
    const tenant = nextTenant();
    const { productId, variantIds, warehouseId } = await stockedProduct(tenant);
    const variantId = variantIds[0]!;
    advance();
    await h.post(
      "/inventory/receive",
      { productId, variantId, warehouseId, quantity: 5 },
      tenant,
      "admin-token",
    );
    advance();
    await h.post(
      "/inventory/adjust",
      { productId, variantId, warehouseId, delta: -1 },
      tenant,
      "operator-token",
    );
    advance();
    // an account that is gone: history written by a principal the label reader does not know
    await wiring.inventory.inventory.adjust({
      tenantId: tenant,
      productId,
      variantId,
      warehouseId,
      mode: "delta",
      delta: 2,
      actorId: "staff-9",
    });
    labelCalls.length = 0;
    const { res, body } = await history(tenant, `?productId=${productId}`, "viewer-token");
    expect(res.statusCode).toBe(200);
    expect(body.items.map((item) => item["actorLabel"])).toEqual([null, "Omar", "Amira"]);
    expect(labelCalls).toHaveLength(1);
    expect([...labelCalls[0]!.ids].sort()).toEqual(["staff-1", "staff-3", "staff-9"]);
  });

  it("a failed label lookup costs the names and logs the tenant and a fixed code only", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const tenant = nextTenant();
    const { productId, variantIds, warehouseId } = await stockedProduct(tenant);
    await h.post(
      "/inventory/receive",
      { productId, variantId: variantIds[0]!, warehouseId, quantity: 5 },
      tenant,
      "admin-token",
    );
    labelReaderFails = "no row for Amira <amira@example.test>";
    const { res, body } = await history(tenant, `?productId=${productId}`, "viewer-token");
    expect(res.statusCode).toBe(200);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.every((item) => item["actorLabel"] === null)).toBe(true);
    expect(warn.mock.calls.filter(([message]) => message.includes("actor labels"))).toEqual([
      [
        "stock history actor labels unavailable",
        { tenantId: tenant, code: "ACTOR_LABELS_UNAVAILABLE" },
      ],
    ]);
    warn.mockRestore();
  });

  it("response JSON has no actorId and no actorEmail key", async () => {
    const tenant = nextTenant();
    const { productId, variantIds, warehouseId } = await stockedProduct(tenant);
    await h.post(
      "/inventory/receive",
      { productId, variantId: variantIds[0], warehouseId, quantity: 5 },
      tenant,
    );
    const { res } = await history(tenant);
    expect(res.body).not.toMatch(
      /actorId|actorEmail|staff-1|"tenantId"|"itemId"|productRef|variantRef/,
    );
    expect(res.body).toContain("actorLabel");
  });

  it("variantId without productId → 422; malformed cursor → 422; first=101 → 422", async () => {
    const tenant = nextTenant();
    const { variantIds } = await stockedProduct(tenant);
    expect(
      (await h.get(`/inventory/adjustments?variantId=${variantIds[0]}`, tenant)).statusCode,
    ).toBe(422);
    expect((await h.get("/inventory/adjustments?after=garbage!", tenant)).statusCode).toBe(422);
    expect((await h.get("/inventory/adjustments?first=101", tenant)).statusCode).toBe(422);
    expect((await h.get("/inventory/adjustments?productId=", tenant)).statusCode).toBe(422);
  });

  it("newest first and stable at equal createdAt", async () => {
    const tenant = nextTenant();
    const { productId, variantIds, warehouseId } = await stockedProduct(tenant);
    const variantId = variantIds[0]!;
    await h.post("/inventory/receive", { productId, variantId, warehouseId, quantity: 10 }, tenant);
    advance();
    await h.post("/inventory/adjust", { productId, variantId, warehouseId, delta: -1 }, tenant);
    advance();
    // three writes inside ONE clock tick: equal createdAt, ordered by id
    await h.post("/inventory/adjust", { productId, variantId, warehouseId, delta: -1 }, tenant);
    await h.post("/inventory/adjust", { productId, variantId, warehouseId, delta: -1 }, tenant);
    await h.post("/inventory/adjust", { productId, variantId, warehouseId, delta: -1 }, tenant);

    const whole = await history(tenant, `?productId=${productId}&first=100`);
    const times = whole.body.items.map((item) => item["createdAt"] as string);
    expect([...times].sort().reverse()).toEqual(times);
    expect(whole.body.items.map((item) => item["delta"])).toEqual([-1, -1, -1, -1, 10]);

    const paged: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 6; i += 1) {
      const page = await history(
        tenant,
        `?productId=${productId}&first=2${after === null ? "" : `&after=${after}`}`,
      );
      paged.push(...page.body.items.map((item) => item["id"] as string));
      if (!page.body.pageInfo.hasNextPage) break;
      after = page.body.pageInfo.endCursor;
    }
    expect(paged).toEqual(whole.body.items.map((item) => item["id"]));
    expect(new Set(paged).size).toBe(5);
  });

  it("one-variant drawer (default composition) includes earlier null-variant entries of the legacy item; a multi-variant drawer and a nonmatching variant do not", async () => {
    const tenant = nextTenant();
    const single = await stockedProduct(tenant, 1);
    const singleVariant = single.variantIds[0]!;
    // earlier history of a legacy product-level row: no variant on the entry (internal caller with an actor)
    advance();
    await wiring.inventory.inventory.receive({
      tenantId: tenant,
      productId: single.productId,
      warehouseId: single.warehouseId,
      quantity: 6,
      actorId: STAFF_IDS.admin,
    });
    advance();
    // a staff edit through the new path targets the same legacy item and names the variant
    expect(
      (
        await h.post(
          "/inventory/adjust",
          {
            productId: single.productId,
            variantId: singleVariant,
            warehouseId: single.warehouseId,
            delta: 1,
          },
          tenant,
        )
      ).statusCode,
    ).toBe(200);

    const drawer = await history(
      tenant,
      `?productId=${single.productId}&variantId=${singleVariant}`,
    );
    expect(drawer.body.items.map((item) => [item["variantId"], item["delta"]])).toEqual([
      [singleVariant, 1],
      [null, 6],
    ]);

    const multi = await stockedProduct(tenant, 2);
    advance();
    await wiring.inventory.inventory.receive({
      tenantId: tenant,
      productId: multi.productId,
      warehouseId: multi.warehouseId,
      quantity: 4,
      actorId: STAFF_IDS.admin,
    });
    advance();
    await h.post(
      "/inventory/adjust",
      {
        productId: multi.productId,
        variantId: multi.variantIds[0],
        warehouseId: multi.warehouseId,
        available: 3,
      },
      tenant,
    );
    const multiDrawer = await history(
      tenant,
      `?productId=${multi.productId}&variantId=${multi.variantIds[0]}`,
    );
    expect(multiDrawer.body.items.map((item) => [item["variantId"], item["delta"]])).toEqual([
      [multi.variantIds[0], 3],
    ]);
    // a variant that does not belong to the single-variant product is not allocated its null history either
    const mismatch = await history(
      tenant,
      `?productId=${single.productId}&variantId=${multi.variantIds[0]}`,
    );
    expect(mismatch.body.items).toEqual([]);
    // the whole-product listing keeps every entry
    const whole = await history(tenant, `?productId=${single.productId}`);
    expect(whole.body.items).toHaveLength(2);
  });

  it("exact key set of InventoryAdjustmentDto", async () => {
    const tenant = nextTenant();
    const { productId, variantIds, warehouseId } = await stockedProduct(tenant);
    await h.post(
      "/inventory/receive",
      {
        productId,
        variantId: variantIds[0],
        warehouseId,
        quantity: 5,
        reason: "received",
        note: "pallet 4",
      },
      tenant,
    );
    const { body } = await history(tenant);
    expect(Object.keys(body)).toEqual(["items", "pageInfo"]);
    expect(Object.keys(body.items[0]!).sort()).toEqual(
      [
        "actorLabel",
        "createdAt",
        "delta",
        "id",
        "kind",
        "note",
        "onHandAfter",
        "productId",
        "reason",
        "reservedAfter",
        "variantId",
        "warehouseId",
      ].sort(),
    );
    expect(body.items[0]).toMatchObject({
      kind: "receive",
      reason: "received",
      delta: 5,
      onHandAfter: 5,
      reservedAfter: 0,
      note: "pallet 4",
      productId,
      variantId: variantIds[0],
      warehouseId,
      actorLabel: "Amira",
    });
    expect(typeof body.items[0]!["createdAt"]).toBe("string");
    expect(new Date(body.items[0]!["createdAt"] as string).toISOString()).toBe(
      body.items[0]!["createdAt"],
    );
  });

  it("tenant isolation: another tenant sees no history", async () => {
    const [t1, t2] = [nextTenant(), nextTenant()];
    const { productId, variantIds, warehouseId } = await stockedProduct(t1);
    await h.post(
      "/inventory/receive",
      { productId, variantId: variantIds[0], warehouseId, quantity: 5 },
      t1,
    );
    expect((await history(t1)).body.items).toHaveLength(1);
    expect((await history(t2)).body.items).toEqual([]);
    expect((await history(t2, `?productId=${productId}`)).body.items).toEqual([]);
  });
});

/**
 * Wave 3b-1b T1-C — system `order_shipment` rows in the history: opt-in filter, optional DTO fields, tenant-scoped
 * batched order-number enrichment, and both compatibility directions (an old client never receives the kind; a new
 * client must tolerate an API that omits the optional fields — see `fieldsOf`).
 */
describe("GET /inventory/adjustments — order_shipment rows (wave 3b-1b)", () => {
  let seq = 0;
  const newId = (): string =>
    `00000000-0000-4000-8000-${(0xb00000 + (seq += 1)).toString(16).padStart(12, "0")}`;

  async function stocked(tenant: string) {
    const fixture = await h.createProduct(tenant);
    const warehouseId = await h.registerLocation(tenant);
    return { productId: fixture.productId, variantId: fixture.variantIds[0]!, warehouseId };
  }
  type Stocked = Awaited<ReturnType<typeof stocked>>;

  /** A staff receive through the real API. */
  async function staffRow(tenant: string, s: Stocked): Promise<void> {
    advance();
    const res = await h.post(
      "/inventory/receive",
      { productId: s.productId, variantId: s.variantId, warehouseId: s.warehouseId, quantity: 5 },
      tenant,
    );
    expect(res.statusCode).toBe(200);
  }

  /** What the dispatch commit writes: a system row, no actor, reason stored `correction`. */
  async function shipmentRow(
    tenant: string,
    s: Stocked,
    orderRef: string,
    itemId: string = newId(),
  ): Promise<{ id: string; fulfillmentOrderId: string }> {
    advance();
    const id = newId();
    const fulfillmentOrderId = newId();
    const claimed = await wiring.inventory.adjustmentLog.claimOrderShipment(
      {
        id,
        tenantId: tenant,
        itemId,
        productRef: s.productId,
        variantRef: s.variantId,
        warehouseId: s.warehouseId,
        kind: "order_shipment",
        reason: "correction",
        delta: -2,
        onHandAfter: 3,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef,
        fulfillmentOrderId,
      },
      tenant,
      {},
    );
    expect(claimed).toBe(true);
    return { id, fulfillmentOrderId };
  }

  /** The fields a client reads, `undefined` when the API did not send them (the old-API shape). */
  const fieldsOf = (item: Record<string, unknown>) => ({
    orderRef: item["orderRef"] as string | undefined,
    fulfillmentOrderId: item["fulfillmentOrderId"] as string | undefined,
    orderNumber: item["orderNumber"] as string | undefined,
  });

  it("an old client (no parameter) never receives order_shipment and the optional keys never appear; the reader is not even called", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#1001" };
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, orderRef);
    await staffRow(tenant, s);
    const { res, body } = await history(tenant, `?productId=${s.productId}`);
    expect(res.statusCode).toBe(200);
    expect(body.items.map((item) => item["kind"])).toEqual(["receive", "receive"]);
    expect(res.body).not.toMatch(/order_shipment|orderRef|fulfillmentOrderId|orderNumber/);
    expect(orderCalls).toEqual([]);
  });

  it("includeOrderShipments=false behaves exactly like the parameter being absent; a non-boolean value is a 422", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, newId());
    const absent = await history(tenant);
    const off = await history(tenant, "?includeOrderShipments=false");
    expect(off.body).toEqual(absent.body);
    expect(off.body.items).toHaveLength(1);
    for (const bad of ["maybe", "1", "TRUE", ""]) {
      expect(
        (await h.get(`/inventory/adjustments?includeOrderShipments=${bad}`, tenant)).statusCode,
        bad,
      ).toBe(422);
    }
  });

  it("opt-in: a mixed staff + system page is complete, the system row carries orderRef, fulfillmentOrderId, orderNumber and no actor", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#1042" };
    await staffRow(tenant, s);
    const shipped = await shipmentRow(tenant, s, orderRef);
    await staffRow(tenant, s);
    labelCalls.length = 0;
    const { res, body } = await history(
      tenant,
      `?productId=${s.productId}&includeOrderShipments=true`,
      "viewer-token",
    );
    expect(res.statusCode).toBe(200);
    expect(body.items.map((item) => item["kind"])).toEqual([
      "receive",
      "order_shipment",
      "receive",
    ]);
    const system = body.items[1]!;
    expect(system).toMatchObject({
      id: shipped.id,
      kind: "order_shipment",
      reason: "correction",
      delta: -2,
      onHandAfter: 3,
      reservedAfter: 0,
      actorLabel: null,
      note: null,
      orderRef,
      fulfillmentOrderId: shipped.fulfillmentOrderId,
      orderNumber: "#1042",
    });
    // staff rows carry none of the optional keys
    for (const staff of [body.items[0]!, body.items[2]!]) {
      expect(Object.keys(staff)).not.toContain("orderRef");
      expect(Object.keys(staff)).not.toContain("orderNumber");
      expect(staff["actorLabel"]).toBe("Amira");
    }
    // the system row names no principal: only the two staff rows' actor is looked up, once
    expect(labelCalls).toHaveLength(1);
    expect([...labelCalls[0]!.ids]).toEqual([STAFF_IDS.admin]);
    // and the page leaks no actor id/email/tenant/item
    expect(res.body).not.toMatch(/actorId|actorEmail|"tenantId"|"itemId"|productRef|variantRef/);
  });

  it("ONE tenant-scoped order-number read per page, only for the system rows' distinct order refs", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const [o1, o2] = [newId(), newId()];
    ORDERS[tenant] = { [o1]: "#1", [o2]: "#2" };
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, o1);
    await shipmentRow(tenant, s, o1);
    await shipmentRow(tenant, s, o2);
    const { body } = await history(tenant, "?includeOrderShipments=true");
    expect(orderCalls).toHaveLength(1);
    expect(orderCalls[0]!.tenantId).toBe(tenant);
    expect([...orderCalls[0]!.ids].sort()).toEqual([o1, o2].sort());
    expect(body.items.map((item) => fieldsOf(item).orderNumber)).toEqual([
      "#2",
      "#1",
      "#1",
      undefined,
    ]);
  });

  it("a page of staff rows only never calls the order reader even with the opt-in", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    await staffRow(tenant, s);
    const { body } = await history(tenant, "?includeOrderShipments=true");
    expect(body.items).toHaveLength(1);
    expect(orderCalls).toEqual([]);
  });

  it("pagination is unaffected: the newest rows are system rows, the default page is still a FULL page of staff rows and walks them all", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const staffIds: string[] = [];
    for (let i = 0; i < 3; i += 1) await staffRow(tenant, s);
    for (let i = 0; i < 3; i += 1) await shipmentRow(tenant, s, newId());

    const first = await history(tenant, "?first=2");
    expect(first.body.items).toHaveLength(2);
    expect(first.body.items.every((item) => item["kind"] === "receive")).toBe(true);
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    staffIds.push(...first.body.items.map((item) => item["id"] as string));
    const second = await history(tenant, `?first=2&after=${first.body.pageInfo.endCursor}`);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.pageInfo.hasNextPage).toBe(false);
    staffIds.push(...second.body.items.map((item) => item["id"] as string));
    expect(new Set(staffIds).size).toBe(3);

    // the opt-in walks the same history with the system rows interleaved at their time
    const all: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await history(
        tenant,
        `?first=2&includeOrderShipments=true${cursor === null ? "" : `&after=${cursor}`}`,
      );
      all.push(...page.body.items.map((item) => item["kind"] as string));
      if (!page.body.pageInfo.hasNextPage) break;
      cursor = page.body.pageInfo.endCursor;
    }
    expect(all).toEqual([
      "order_shipment",
      "order_shipment",
      "order_shipment",
      "receive",
      "receive",
      "receive",
    ]);
  });

  it("a missing or deleted order → the entry stays, with orderRef but NO orderNumber (omitted, never null or invented)", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const gone = newId();
    ORDERS[tenant] = {};
    await shipmentRow(tenant, s, gone);
    const { res, body } = await history(tenant, "?includeOrderShipments=true");
    expect(res.statusCode).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0]).toMatchObject({ kind: "order_shipment", orderRef: gone });
    expect(Object.keys(body.items[0]!)).not.toContain("orderNumber");
    expect(res.body).not.toContain('null,"orderNumber"');
  });

  it("an order id that is not a UUID is passed through to the (UUID-filtering) reader and resolves to nothing", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    await shipmentRow(tenant, s, "legacy-order-7");
    const { body } = await history(tenant, "?includeOrderShipments=true");
    expect(body.items[0]).toMatchObject({ orderRef: "legacy-order-7" });
    expect(fieldsOf(body.items[0]!).orderNumber).toBeUndefined();
  });

  it("cross-tenant enrichment is refused: an order id of ANOTHER tenant yields no number and the other tenant's number never leaks", async () => {
    const [mine, theirs] = [nextTenant(), nextTenant()];
    const s = await stocked(mine);
    const foreignOrder = newId();
    ORDERS[theirs] = { [foreignOrder]: "#SECRET-77" };
    ORDERS[mine] = {};
    await shipmentRow(mine, s, foreignOrder);
    const { res, body } = await history(mine, "?includeOrderShipments=true");
    expect(res.statusCode).toBe(200);
    expect(orderCalls.map((call) => call.tenantId)).toEqual([mine]);
    expect(fieldsOf(body.items[0]!)).toEqual({
      orderRef: foreignOrder,
      fulfillmentOrderId: expect.any(String),
      orderNumber: undefined,
    });
    expect(res.body).not.toContain("SECRET");
    // and another tenant sees none of this tenant's system rows
    expect((await history(theirs, "?includeOrderShipments=true")).body.items).toEqual([]);
  });

  it('the order reader throws → still 200 with every entry, no numbers ("Shipped" without a link), no fabricated value', async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#1001" };
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, orderRef);
    orderReaderFails = true;
    const { res, body } = await history(tenant, "?includeOrderShipments=true");
    expect(res.statusCode).toBe(200);
    expect(body.items.map((item) => item["kind"])).toEqual(["order_shipment", "receive"]);
    expect(body.items[0]).toMatchObject({ orderRef });
    expect(fieldsOf(body.items[0]!).orderNumber).toBeUndefined();
    expect(orderCalls).toHaveLength(1);
  });

  it("exact key set of a system row; every new key is optional so a client of an API that omits them (old shape) is unaffected", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#9" };
    await shipmentRow(tenant, s, orderRef);
    const withNumber = await history(tenant, "?includeOrderShipments=true");
    expect(Object.keys(withNumber.body.items[0]!).sort()).toEqual(
      [
        "actorLabel",
        "createdAt",
        "delta",
        "fulfillmentOrderId",
        "id",
        "kind",
        "note",
        "onHandAfter",
        "orderNumber",
        "orderRef",
        "productId",
        "reason",
        "reservedAfter",
        "variantId",
        "warehouseId",
      ].sort(),
    );
    // the shape an OLD API returns for the same request: the unknown parameter is ignored and the keys are absent
    const oldShape = { ...withNumber.body.items[0]! };
    delete oldShape["orderRef"];
    delete oldShape["fulfillmentOrderId"];
    delete oldShape["orderNumber"];
    expect(fieldsOf(oldShape)).toEqual({
      orderRef: undefined,
      fulfillmentOrderId: undefined,
      orderNumber: undefined,
    });
  });

  it("inventory:read is still the only permission and the opt-in is allowed for viewer; 401 without a token", async () => {
    const tenant = nextTenant();
    for (const token of ["viewer-token", "operator-token", "admin-token"]) {
      expect(
        (await h.get("/inventory/adjustments?includeOrderShipments=true", tenant, token))
          .statusCode,
      ).toBe(200);
    }
    expect(
      (
        await h.get(
          "/inventory/adjustments?includeOrderShipments=true",
          tenant,
          "unknown-role-token",
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (await h.get("/inventory/adjustments?includeOrderShipments=true", tenant, "expired-token"))
        .statusCode,
    ).toBe(401);
  });
});

/**
 * Wave 3b-1b-3 T1b — system `order_return` rows in the history: the `includeOrderReturns` opt-in is INDEPENDENT of
 * `includeOrderShipments`, the DTO carries `returnRequestId`/`orderRef`/`orderNumber` and the real staff actor, and the
 * order numbers of BOTH system kinds resolve through ONE batched, tenant-scoped read per page.
 */
describe("GET /inventory/adjustments — order_return rows (wave 3b-1b-3)", () => {
  let seq = 0;
  const newId = (): string =>
    `00000000-0000-4000-8000-${(0xc00000 + (seq += 1)).toString(16).padStart(12, "0")}`;

  async function stocked(tenant: string) {
    const fixture = await h.createProduct(tenant);
    const warehouseId = await h.registerLocation(tenant);
    return { productId: fixture.productId, variantId: fixture.variantIds[0]!, warehouseId };
  }
  type Stocked = Awaited<ReturnType<typeof stocked>>;

  async function staffRow(tenant: string, s: Stocked): Promise<void> {
    advance();
    const res = await h.post(
      "/inventory/receive",
      { productId: s.productId, variantId: s.variantId, warehouseId: s.warehouseId, quantity: 5 },
      tenant,
    );
    expect(res.statusCode).toBe(200);
  }

  async function shipmentRow(tenant: string, s: Stocked, orderRef: string): Promise<string> {
    advance();
    const id = newId();
    const claimed = await wiring.inventory.adjustmentLog.claimOrderShipment(
      {
        id,
        tenantId: tenant,
        itemId: newId(),
        productRef: s.productId,
        variantRef: s.variantId,
        warehouseId: s.warehouseId,
        kind: "order_shipment",
        reason: "correction",
        delta: -2,
        onHandAfter: 3,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef,
        fulfillmentOrderId: newId(),
      },
      tenant,
      {},
    );
    expect(claimed).toBe(true);
    return id;
  }

  /** What an accepted return's restock writes: a system row carrying the staff actor and the return id. */
  async function returnRow(
    tenant: string,
    s: Stocked,
    orderRef: string,
    returnRequestId: string = newId(),
  ): Promise<{ id: string; returnRequestId: string }> {
    advance();
    const id = newId();
    const claimed = await wiring.inventory.adjustmentLog.claimOrderReturn(
      {
        id,
        tenantId: tenant,
        itemId: newId(),
        productRef: s.productId,
        variantRef: s.variantId,
        warehouseId: s.warehouseId,
        kind: "order_return",
        reason: "return_restock",
        delta: 2,
        onHandAfter: 7,
        reservedAfter: 0,
        actorId: STAFF_IDS.operator,
        note: null,
        orderRef,
        returnRequestId,
      },
      tenant,
      {},
    );
    expect(claimed).toBe(true);
    return { id, returnRequestId };
  }

  const kinds = (body: { items: Record<string, unknown>[] }) =>
    body.items.map((item) => item["kind"]);

  it("a shipments-only client (includeOrderShipments=true alone) NEVER receives an order_return row, and neither does an old client", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#2001" };
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, orderRef);
    const restocked = await returnRow(tenant, s, orderRef);
    const shipmentsOnly = await history(tenant, "?includeOrderShipments=true");
    expect(kinds(shipmentsOnly.body)).toEqual(["order_shipment", "receive"]);
    expect(shipmentsOnly.res.body).not.toMatch(/order_return|returnRequestId/);
    expect(shipmentsOnly.res.body).not.toContain(restocked.id);
    const old = await history(tenant);
    expect(kinds(old.body)).toEqual(["receive"]);
    expect(old.res.body).not.toMatch(/order_return|returnRequestId|orderRef/);
  });

  it("includeOrderReturns=false behaves exactly like the parameter being absent; a non-boolean value is a 422", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    await staffRow(tenant, s);
    await returnRow(tenant, s, newId());
    const absent = await history(tenant);
    const off = await history(tenant, "?includeOrderReturns=false");
    expect(off.body).toEqual(absent.body);
    expect(off.body.items).toHaveLength(1);
    for (const bad of ["maybe", "1", "TRUE", ""]) {
      expect(
        (await h.get(`/inventory/adjustments?includeOrderReturns=${bad}`, tenant)).statusCode,
        bad,
      ).toBe(422);
    }
  });

  it("the four flag combinations over a mixed page reach the facade independently", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, orderRef);
    await returnRow(tenant, s, orderRef);
    const run = async (query: string) => kinds((await history(tenant, query)).body);
    expect(await run("")).toEqual(["receive"]);
    expect(await run("?includeOrderShipments=true")).toEqual(["order_shipment", "receive"]);
    expect(await run("?includeOrderReturns=true")).toEqual(["order_return", "receive"]);
    expect(await run("?includeOrderShipments=true&includeOrderReturns=true")).toEqual([
      "order_return",
      "order_shipment",
      "receive",
    ]);
    expect(await run("?includeOrderShipments=false&includeOrderReturns=false")).toEqual([
      "receive",
    ]);
  });

  it("refund rows have their own opt-in and carry the refund, the order and the person who asked", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const [orderRef, refundRequestId] = [newId(), newId()];
    ORDERS[tenant] = { [orderRef]: "#2043" };
    await staffRow(tenant, s);
    await returnRow(tenant, s, orderRef);
    advance();
    await wiring.inventory.adjustmentLog.claimOrderRefund(
      {
        id: newId(),
        tenantId: tenant,
        itemId: newId(),
        productRef: s.productId,
        variantRef: s.variantId,
        warehouseId: s.warehouseId,
        kind: "order_refund",
        reason: "return_restock",
        delta: 1,
        onHandAfter: 8,
        reservedAfter: 0,
        actorId: STAFF_IDS.operator,
        note: null,
        orderRef,
        refundRequestId,
      },
      tenant,
      {},
    );
    const others = await history(tenant, "?includeOrderShipments=true&includeOrderReturns=true");
    expect(kinds(others.body)).toEqual(["order_return", "receive"]);
    expect(others.res.body).not.toMatch(/order_refund|refundRequestId/);
    expect(kinds((await history(tenant, "?includeOrderRefunds=false")).body)).toEqual(["receive"]);
    const { body } = await history(tenant, "?includeOrderRefunds=true");
    expect(kinds(body)).toEqual(["order_refund", "receive"]);
    expect(body.items[0]).toMatchObject({
      delta: 1,
      actorLabel: "Omar",
      orderRef,
      orderNumber: "#2043",
      refundRequestId,
    });
    expect(body.items[0]).not.toHaveProperty("returnRequestId");
    expect((await h.get("/inventory/adjustments?includeOrderRefunds=1", tenant)).statusCode).toBe(
      422,
    );
  });

  it("opt-in: the return row carries returnRequestId, orderRef, orderNumber and the REAL actor label (never an id or email)", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    ORDERS[tenant] = { [orderRef]: "#2042" };
    await staffRow(tenant, s);
    const restocked = await returnRow(tenant, s, orderRef);
    const { res, body } = await history(
      tenant,
      `?productId=${s.productId}&includeOrderReturns=true`,
      "viewer-token",
    );
    expect(res.statusCode).toBe(200);
    expect(body.items[0]).toMatchObject({
      id: restocked.id,
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 7,
      reservedAfter: 0,
      note: null,
      actorLabel: "Omar",
      orderRef,
      returnRequestId: restocked.returnRequestId,
      orderNumber: "#2042",
    });
    expect(Object.keys(body.items[0]!)).not.toContain("fulfillmentOrderId");
    expect(Object.keys(body.items[1]!)).not.toContain("returnRequestId");
    expect(res.body).not.toMatch(/actorId|actorEmail|"tenantId"|"itemId"|productRef|variantRef/);
    expect(Object.keys(body.items[0]!).sort()).toEqual(
      [
        "actorLabel",
        "createdAt",
        "delta",
        "id",
        "kind",
        "note",
        "onHandAfter",
        "orderNumber",
        "orderRef",
        "productId",
        "reason",
        "reservedAfter",
        "returnRequestId",
        "variantId",
        "warehouseId",
      ].sort(),
    );
  });

  it("ONE batched tenant-scoped order-number read per page covers BOTH kinds' distinct order refs", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const [o1, o2, o3] = [newId(), newId(), newId()];
    ORDERS[tenant] = { [o1]: "#1", [o2]: "#2", [o3]: "#3" };
    await staffRow(tenant, s);
    await shipmentRow(tenant, s, o1);
    await returnRow(tenant, s, o1);
    await returnRow(tenant, s, o2);
    await shipmentRow(tenant, s, o3);
    const { body } = await history(tenant, "?includeOrderShipments=true&includeOrderReturns=true");
    expect(orderCalls).toHaveLength(1);
    expect(orderCalls[0]!.tenantId).toBe(tenant);
    expect([...orderCalls[0]!.ids].sort()).toEqual([o1, o2, o3].sort());
    expect(body.items.map((item) => item["orderNumber"])).toEqual([
      "#3",
      "#2",
      "#1",
      "#1",
      undefined,
    ]);
  });

  it("returns-only opt-in with staff rows only never calls the order reader; an order-less page of returns is still one call", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    await staffRow(tenant, s);
    await history(tenant, "?includeOrderReturns=true");
    expect(orderCalls).toEqual([]);
    await returnRow(tenant, s, newId());
    await history(tenant, "?includeOrderReturns=true");
    expect(orderCalls).toHaveLength(1);
  });

  it("an alias-cased order_ref resolves to NO number (the reader keys by canonical lower-case id): the entry stays, orderNumber omitted", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const canonical = `00000000-0000-4000-8000-${(0xc0ffee).toString(16).padStart(12, "0")}`;
    ORDERS[tenant] = { [canonical]: "#77" };
    await returnRow(tenant, s, canonical.toUpperCase());
    const { body } = await history(tenant, "?includeOrderReturns=true");
    expect(body.items[0]).toMatchObject({
      kind: "order_return",
      orderRef: canonical.toUpperCase(),
    });
    expect(Object.keys(body.items[0]!)).not.toContain("orderNumber");
  });

  it("mixed cursors: pages of 2 walk shipments, returns and staff rows once each, every flag combination", async () => {
    const tenant = nextTenant();
    const s = await stocked(tenant);
    const orderRef = newId();
    for (let i = 0; i < 2; i += 1) {
      await staffRow(tenant, s);
      await shipmentRow(tenant, s, orderRef);
      await returnRow(tenant, s, orderRef);
    }
    const walk = async (flags: string) => {
      const all: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await history(
          tenant,
          `?first=2${flags}${cursor === null ? "" : `&after=${cursor}`}`,
        );
        all.push(...page.body.items.map((item) => item["id"] as string));
        if (!page.body.pageInfo.hasNextPage) break;
        cursor = page.body.pageInfo.endCursor;
      }
      return all;
    };
    expect(await walk("")).toHaveLength(2);
    expect(await walk("&includeOrderShipments=true")).toHaveLength(4);
    expect(await walk("&includeOrderReturns=true")).toHaveLength(4);
    const everything = await walk("&includeOrderShipments=true&includeOrderReturns=true");
    expect(everything).toHaveLength(6);
    expect(new Set(everything).size).toBe(6);
  });

  it("another tenant never sees this tenant's return rows, even with both opt-ins", async () => {
    const [mine, theirs] = [nextTenant(), nextTenant()];
    const s = await stocked(mine);
    await returnRow(mine, s, newId());
    expect(
      (await history(theirs, "?includeOrderShipments=true&includeOrderReturns=true")).body.items,
    ).toEqual([]);
  });

  it("inventory:read is the only permission for the new opt-in; unknown role 403, expired token 401", async () => {
    const tenant = nextTenant();
    for (const token of ["viewer-token", "operator-token", "admin-token"]) {
      expect(
        (await h.get("/inventory/adjustments?includeOrderReturns=true", tenant, token)).statusCode,
      ).toBe(200);
    }
    expect(
      (await h.get("/inventory/adjustments?includeOrderReturns=true", tenant, "unknown-role-token"))
        .statusCode,
    ).toBe(403);
    expect(
      (await h.get("/inventory/adjustments?includeOrderReturns=true", tenant, "expired-token"))
        .statusCode,
    ).toBe(401);
  });
});
