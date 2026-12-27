import { RoleTableAccessControl } from "@platform/auth";
import type { Cache, IdempotencyKeyStore } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type * as InventoryModule from "@platform/inventory";
import type { WiredInventory } from "@platform/inventory";
import { ConcurrencyError } from "@platform/utils";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { createAdminHttpApi } from "./server";

/**
 * The REAL `wireInventory`, passed through unchanged, with the wired result remembered so the concurrency tests can
 * inject a failure into the very repository the HTTP stack uses (the use cases hold this instance).
 */
const wiring = vi.hoisted(() => ({ inventory: undefined as unknown as WiredInventory }));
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

/**
 * Wave 3a-2 / T2-C — the three staff stock write routes through the REAL stack: zod (strict bodies), real
 * `RoleTableAccessControl` with admin/operator/viewer/unknown-role tokens, the target validator over the real
 * catalog + warehouse registry, the use cases with their in-memory tenant transaction, and the HTTP idempotency
 * cache. Fixtures are created through the API itself.
 */
const NOW = new Date("2026-12-02T10:00:00.000Z");
const TENANT = "t-1";

const claims = new Set<string>();
const responseStore = new Map<string, unknown>();
/** Snapshots under an idempotency key holding this text cannot be stored. */
let unstorable: string | null = null;
/** As in Redis, where the claim and the snapshot share one key: reading a claim fails to parse. */
let oneKeyspace = false;

async function buildApp(): Promise<FastifyInstance> {
  const cache: Cache = {
    get: async <T>(k: string) => {
      if (oneKeyspace && claims.has(k) && !responseStore.has(k)) JSON.parse("claim-token");
      return (responseStore.get(k) as T | undefined) ?? null;
    },
    set: async (k, v) => {
      if (unstorable !== null && k.includes(unstorable)) throw new Error("store down");
      responseStore.set(k, JSON.parse(JSON.stringify(v)));
    },
    delete: async (k) => void responseStore.delete(k),
    has: async (k) => responseStore.has(k),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: async (key) => {
      if (claims.has(key)) return null;
      claims.add(key);
      return { key, token: "t", release: async () => claims.delete(key) };
    },
  };
  return createAdminHttpApi({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock: { now: () => NOW },
    auditTrail: new InMemoryAuditTrail(),
    authenticator: {
      verify: async (token) =>
        token === "admin-token"
          ? { id: "staff-1", kind: "staff", roles: ["admin"] }
          : token === "operator-token"
            ? { id: "staff-3", kind: "staff", roles: ["operator"] }
            : token === "viewer-token"
              ? { id: "staff-2", kind: "staff", roles: ["viewer"] }
              : token === "unknown-role-token"
                ? { id: "staff-8", kind: "staff", roles: ["intern"] }
                : null,
    },
    accessControl: new RoleTableAccessControl(),
    rateLimiter: { consume: async () => ({ allowed: true, remaining: 99, retryAfterMs: 0 }) },
    idempotencyKeys,
    responseCache: cache,
  });
}

let app: FastifyInstance;
let counter = 0;

function headers(token: string, key?: string) {
  return {
    authorization: `Bearer ${token}`,
    "x-tenant-id": TENANT,
    ...(key === undefined ? {} : { "idempotency-key": key }),
  };
}
function post(path: string, payload?: object, token = "admin-token", key?: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1${path}`,
    headers: headers(token, key),
    ...(payload === undefined ? {} : { payload }),
  });
}
function get(path: string, token = "admin-token") {
  return app.inject({ method: "GET", url: `/api/v1${path}`, headers: headers(token) });
}

interface Fixture {
  readonly productId: string;
  readonly variantIds: string[];
}
async function createProduct(variantCount = 1, tracksInventory = true): Promise<Fixture> {
  counter += 1;
  const created = await post("/products", {
    sku: `W-${counter}`,
    name: `Write ${counter}`,
    slug: `write-${counter}`,
    variants: Array.from({ length: variantCount }, (_, i) => ({
      sku: `W-${counter}-V${i + 1}`,
      priceAmountMinor: 1000,
      currency: "USD",
    })),
  });
  expect(created.statusCode).toBe(201);
  const productId = (created.json() as { id: string }).id;
  const detail = (await get(`/products/${productId}`)).json() as {
    variants: { id: string; sku: string }[];
  };
  if (!tracksInventory) {
    for (const variant of detail.variants) {
      const updated = await post(`/products/${productId}/variants/${variant.id}`, {
        sku: variant.sku,
        priceAmountMinor: 1000,
        currency: "USD",
        tracksInventory: false,
      });
      expect(updated.statusCode).toBe(200);
    }
  }
  return { productId, variantIds: detail.variants.map((variant) => variant.id) };
}
async function registerLocation(): Promise<string> {
  counter += 1;
  const res = await post("/warehouses", { code: `W-LOC-${counter}`, name: `Location ${counter}` });
  expect(res.statusCode).toBe(201);
  return (res.json() as { warehouseId: string }).warehouseId;
}
async function inactiveLocation(): Promise<string> {
  const warehouseId = await registerLocation();
  const res = await post(`/warehouses/${warehouseId}/deactivate`);
  expect(res.statusCode).toBe(200);
  return warehouseId;
}
interface Row {
  warehouseId: string;
  variantId: string | null;
  onHand: number;
  reserved: number;
  available: number;
}
async function rows(productId: string): Promise<Row[]> {
  const res = await get(`/products/${productId}/inventory`);
  expect(res.statusCode).toBe(200);
  return res.json() as Row[];
}
async function stockOf(productId: string, variantId: string, warehouseId: string) {
  return (await rows(productId)).find(
    (row) => row.variantId === variantId && row.warehouseId === warehouseId,
  );
}

/** A tracked one-variant product holding onHand 10 / reserved 3 at a fresh location. */
async function stocked() {
  const { productId, variantIds } = await createProduct(1);
  const variantId = variantIds[0] ?? "";
  const warehouseId = await registerLocation();
  expect(
    (await post("/inventory/receive", { productId, variantId, warehouseId, quantity: 10 }))
      .statusCode,
  ).toBe(200);
  const reserved = await post("/inventory/reserve", {
    productId,
    variantId,
    warehouseId,
    quantity: 3,
    reference: `order-${counter}`,
  });
  expect(reserved.statusCode).toBe(201);
  return { productId, variantId, warehouseId };
}

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  expect.hasAssertions();
});

describe("POST /inventory/adjust — the wire contract (R2)", () => {
  it("Set Available 5 posts {available:5} → 200 and stock reads back", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      available: 5,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      outcome: "adjusted",
      onHand: 8,
      reserved: 3,
      available: 5,
    });
    // a non-null historyId proves the authenticated principal id reached the use case as the actor
    expect((res.json() as { historyId: string | null }).historyId).toEqual(expect.any(String));
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({
      onHand: 8,
      available: 5,
    });
  });

  it("Set On hand 5 posts {onHand:5}", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", { productId, variantId, warehouseId, onHand: 5 });
    expect(res.statusCode).toBe(200);
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({
      onHand: 5,
      available: 2,
    });
  });

  it("Adjust by -2 posts {delta:-2}", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", { productId, variantId, warehouseId, delta: -2 });
    expect(res.statusCode).toBe(200);
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({
      onHand: 8,
      available: 5,
    });
  });

  it("missing row via {available:n} creates; legacy {onHand} on a missing row → 404", async () => {
    const { productId, variantIds } = await createProduct(1);
    const variantId = variantIds[0] ?? "";
    const warehouseId = await registerLocation();

    const legacy = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      onHand: 4,
    });
    expect(legacy.statusCode).toBe(404);
    expect(await rows(productId)).toEqual([]);

    const created = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      available: 4,
    });
    expect(created.statusCode).toBe(200);
    expect(created.json()).toMatchObject({ outcome: "created", onHand: 4, available: 4 });
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 4 });
  });

  it("a variant-less body resolves the product's only variant", async () => {
    const { productId, variantIds } = await createProduct(1);
    const warehouseId = await registerLocation();
    const res = await post("/inventory/adjust", { productId, warehouseId, delta: 6 });
    expect(res.statusCode).toBe(200);
    expect((await rows(productId))[0]).toMatchObject({ variantId: variantIds[0], onHand: 6 });
  });

  it("a multi-variant product needs a variantId (422) and each variant keeps its own row", async () => {
    const { productId, variantIds } = await createProduct(2);
    const warehouseId = await registerLocation();
    const missing = await post("/inventory/adjust", { productId, warehouseId, delta: 2 });
    expect(missing.statusCode).toBe(422);
    for (const [index, variantId] of variantIds.entries()) {
      const res = await post("/inventory/adjust", {
        productId,
        variantId,
        warehouseId,
        available: index + 1,
      });
      expect(res.statusCode).toBe(200);
    }
    expect((await rows(productId)).map((row) => row.onHand).sort()).toEqual([1, 2]);
  });

  it("delta 0 → 200 noop", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", { productId, variantId, warehouseId, delta: 0 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ outcome: "noop", historyId: null, onHand: 10, reserved: 3 });
  });
});

describe("stock write validation — nothing changes on a refusal", () => {
  async function unchanged(productId: string, variantId: string, warehouseId: string) {
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({
      onHand: 10,
      reserved: 3,
    });
  }

  it("unknown 'mode' field → 422", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      mode: "available",
      available: 5,
    });
    expect(res.statusCode).toBe(422);
    await unchanged(productId, variantId, warehouseId);
  });

  it("posted tenantId or actorId → 422 (strict) on receive, adjust and transfer", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    for (const extra of [{ tenantId: "t-2" }, { actorId: "someone-else" }]) {
      const adjust = await post("/inventory/adjust", {
        productId,
        variantId,
        warehouseId,
        available: 5,
        ...extra,
      });
      const receive = await post("/inventory/receive", {
        productId,
        variantId,
        warehouseId,
        quantity: 1,
        ...extra,
      });
      const transfer = await post("/inventory/transfer", {
        productId,
        variantId,
        sourceWarehouseId: warehouseId,
        destinationWarehouseId: other,
        quantity: 1,
        ...extra,
      });
      expect([adjust.statusCode, receive.statusCode, transfer.statusCode]).toEqual([422, 422, 422]);
    }
    await unchanged(productId, variantId, warehouseId);
  });

  it("XOR failures: none, onHand+delta, available+delta, all three → 422", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const target = { productId, variantId, warehouseId };
    for (const quantities of [
      {},
      { onHand: 2, delta: 1 },
      { available: 2, delta: 1 },
      { onHand: 2, available: 1 },
      { onHand: 2, available: 1, delta: 1 },
    ]) {
      const res = await post("/inventory/adjust", { ...target, ...quantities });
      expect(res.statusCode, JSON.stringify(quantities)).toBe(422);
    }
    await unchanged(productId, variantId, warehouseId);
  });

  it("negative available → 422 (never accepted because onHand would stay ≥ 0)", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      available: -1,
    });
    expect(res.statusCode).toBe(422);
    const fraction = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      delta: 1.5,
    });
    expect(fraction.statusCode).toBe(422);
    const huge = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      onHand: 2_147_483_648,
    });
    expect(huge.statusCode).toBe(422);
    await unchanged(productId, variantId, warehouseId);
  });

  it("invalid reason and 201-char note on receive, adjust AND transfer → 422 with stock unchanged", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const bad = [{ reason: "adjusted" }, { reason: "" }, { note: "x".repeat(201) }];
    for (const meta of bad) {
      const adjust = await post("/inventory/adjust", {
        productId,
        variantId,
        warehouseId,
        onHand: 9,
        ...meta,
      });
      const receive = await post("/inventory/receive", {
        productId,
        variantId,
        warehouseId,
        quantity: 1,
        ...meta,
      });
      const transfer = await post("/inventory/transfer", {
        productId,
        variantId,
        sourceWarehouseId: warehouseId,
        destinationWarehouseId: other,
        quantity: 1,
        ...meta,
      });
      expect(
        [adjust.statusCode, receive.statusCode, transfer.statusCode],
        JSON.stringify(meta),
      ).toEqual([422, 422, 422]);
    }
    await unchanged(productId, variantId, warehouseId);
    expect(await stockOf(productId, variantId, other)).toBeUndefined();
  });

  it("accepts each documented reason and a 200-char note on all three routes", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const note = "n".repeat(200);
    expect(
      (
        await post("/inventory/receive", {
          productId,
          variantId,
          warehouseId,
          quantity: 1,
          reason: "return_restock",
          note,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await post("/inventory/adjust", {
          productId,
          variantId,
          warehouseId,
          delta: -1,
          reason: "damaged",
          note,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await post("/inventory/transfer", {
          productId,
          variantId,
          sourceWarehouseId: warehouseId,
          destinationWarehouseId: other,
          quantity: 1,
          reason: "count",
          note,
        })
      ).statusCode,
    ).toBe(200);
  });

  it("business-rule refusals carry BUSINESS_RULE (never CONFLICT) so the web can tell them from an in-flight key", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await post("/inventory/adjust", { productId, variantId, warehouseId, onHand: 2 });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "BUSINESS_RULE", retryable: false });
    await unchanged(productId, variantId, warehouseId);
  });
});

describe("target validation (A2.4) — no side effect on a refusal", () => {
  it("unknown product, inactive warehouse and untracked variant refuse receive/adjust/transfer with no stock/outbox change", async () => {
    const good = await createProduct(1);
    const goodVariant = good.variantIds[0] ?? "";
    const active = await registerLocation();
    const inactive = await inactiveLocation();
    const untracked = await createProduct(1, false);
    const untrackedVariant = untracked.variantIds[0] ?? "";
    const unknown = "00000000-0000-4000-8000-0000000000aa";

    const attempts: {
      name: string;
      expected: number;
      calls: (() => Promise<{ statusCode: number }>)[];
    }[] = [
      {
        name: "unknown product",
        expected: 404,
        calls: [
          () =>
            post("/inventory/receive", { productId: unknown, warehouseId: active, quantity: 1 }),
          () =>
            post("/inventory/adjust", { productId: unknown, warehouseId: active, available: 1 }),
          () =>
            post("/inventory/transfer", {
              productId: unknown,
              sourceWarehouseId: active,
              destinationWarehouseId: inactive,
              quantity: 1,
            }),
        ],
      },
      {
        name: "inactive warehouse",
        expected: 404,
        calls: [
          () =>
            post("/inventory/receive", {
              productId: good.productId,
              variantId: goodVariant,
              warehouseId: inactive,
              quantity: 1,
            }),
          () =>
            post("/inventory/adjust", {
              productId: good.productId,
              variantId: goodVariant,
              warehouseId: inactive,
              available: 1,
            }),
        ],
      },
      {
        name: "untracked variant",
        expected: 409,
        calls: [
          () =>
            post("/inventory/receive", {
              productId: untracked.productId,
              variantId: untrackedVariant,
              warehouseId: active,
              quantity: 1,
            }),
          () =>
            post("/inventory/adjust", {
              productId: untracked.productId,
              variantId: untrackedVariant,
              warehouseId: active,
              available: 1,
            }),
          () =>
            post("/inventory/transfer", {
              productId: untracked.productId,
              variantId: untrackedVariant,
              sourceWarehouseId: active,
              destinationWarehouseId: inactive,
              quantity: 1,
            }),
        ],
      },
    ];
    for (const attempt of attempts) {
      for (const call of attempt.calls) {
        expect((await call()).statusCode, attempt.name).toBe(attempt.expected);
      }
    }
    expect(await rows(good.productId)).toEqual([]);
    expect(await rows(untracked.productId)).toEqual([]);
  });

  it("an unknown or foreign variant is a 404", async () => {
    const one = await createProduct(1);
    const two = await createProduct(1);
    const warehouseId = await registerLocation();
    const res = await post("/inventory/receive", {
      productId: one.productId,
      variantId: two.variantIds[0],
      warehouseId,
      quantity: 1,
    });
    expect(res.statusCode).toBe(404);
    expect(await rows(one.productId)).toEqual([]);
  });

  it("transfer validates BOTH locations", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const inactive = await inactiveLocation();
    const toInactive = await post("/inventory/transfer", {
      productId,
      variantId,
      sourceWarehouseId: warehouseId,
      destinationWarehouseId: inactive,
      quantity: 1,
    });
    const fromInactive = await post("/inventory/transfer", {
      productId,
      variantId,
      sourceWarehouseId: inactive,
      destinationWarehouseId: warehouseId,
      quantity: 1,
    });
    const unknownDestination = await post("/inventory/transfer", {
      productId,
      variantId,
      sourceWarehouseId: warehouseId,
      destinationWarehouseId: "00000000-0000-4000-8000-0000000000bb",
      quantity: 1,
    });
    expect([toInactive.statusCode, fromInactive.statusCode, unknownDestination.statusCode]).toEqual(
      [404, 404, 404],
    );
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({
      onHand: 10,
      reserved: 3,
    });
  });

  it("a valid transfer moves stock, answering the transferred outcome", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const res = await post("/inventory/transfer", {
      productId,
      variantId,
      sourceWarehouseId: warehouseId,
      destinationWarehouseId: other,
      quantity: 2,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      outcome: "transferred",
      sourceAvailable: 5,
      destinationAvailable: 2,
    });
    expect((res.json() as { historyIds: string[] }).historyIds).toHaveLength(2);
  });
});

describe("permissions (real RoleTableAccessControl)", () => {
  it("viewer → 403 on receive, adjust, transfer; operator and admin → 200", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const body = {
      receive: { productId, variantId, warehouseId, quantity: 1 },
      adjust: { productId, variantId, warehouseId, delta: 1 },
      transfer: {
        productId,
        variantId,
        sourceWarehouseId: warehouseId,
        destinationWarehouseId: other,
        quantity: 1,
      },
    };
    for (const token of ["viewer-token", "unknown-role-token"]) {
      expect((await post("/inventory/receive", body.receive, token)).statusCode, token).toBe(403);
      expect((await post("/inventory/adjust", body.adjust, token)).statusCode, token).toBe(403);
      expect((await post("/inventory/transfer", body.transfer, token)).statusCode, token).toBe(403);
    }
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 10 });
    for (const token of ["operator-token", "admin-token"]) {
      expect((await post("/inventory/receive", body.receive, token)).statusCode, token).toBe(200);
      expect((await post("/inventory/adjust", body.adjust, token)).statusCode, token).toBe(200);
      expect((await post("/inventory/transfer", body.transfer, token)).statusCode, token).toBe(200);
    }
  });

  it("no token → 401 and nothing is written", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/inventory/adjust",
      headers: { "x-tenant-id": TENANT },
      payload: { productId, variantId, warehouseId, delta: 1 },
    });
    expect(res.statusCode).toBe(401);
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 10 });
  });

  it("a refused viewer call performs no target lookup side effect (stock untouched even for a bad target)", async () => {
    const res = await post(
      "/inventory/receive",
      { productId: "00000000-0000-4000-8000-0000000000cc", warehouseId: "nope", quantity: 1 },
      "viewer-token",
    );
    expect(res.statusCode).toBe(403);
  });
});

describe("idempotency (R12 backend half)", () => {
  it("same key + same body replays the same response and the stock changes once", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const body = { productId, variantId, warehouseId, quantity: 4 };
    const key = `key-${crypto.randomUUID()}`;
    const first = await post("/inventory/receive", body, "admin-token", key);
    const replay = await post("/inventory/receive", body, "admin-token", key);
    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 14 });

    const adjustKey = `key-${crypto.randomUUID()}`;
    const adjust = { productId, variantId, warehouseId, delta: -4 };
    const a = await post("/inventory/adjust", adjust, "admin-token", adjustKey);
    const b = await post("/inventory/adjust", adjust, "admin-token", adjustKey);
    expect(b.json()).toEqual(a.json());
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 10 });
  });

  it("a replayed REFUSAL is replayed too (no second attempt)", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const key = `key-${crypto.randomUUID()}`;
    const body = { productId, variantId, warehouseId, onHand: 2 };
    const first = await post("/inventory/adjust", body, "admin-token", key);
    const replay = await post("/inventory/adjust", body, "admin-token", key);
    expect([first.statusCode, replay.statusCode]).toEqual([409, 409]);
    expect(replay.json()).toEqual(first.json());
  });

  it("same key while the first call is in flight → 409 code CONFLICT retryable true, and nothing is written", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const key = `key-${crypto.randomUUID()}`;
    claims.add(`tenant:${TENANT}:idem:${key}`); // the first request is still running
    const res = await post(
      "/inventory/receive",
      { productId, variantId, warehouseId, quantity: 5 },
      "admin-token",
      key,
    );
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: "CONFLICT", retryable: true });
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 10 });
  });
});

describe("ConcurrencyError through the real HTTP stack (C7/R12 retry classification)", () => {
  /** Makes the n-th (1-based) item save of the next request really persist and then throw, like a lost version race. */
  function failSaveAfterWriting(nth: number) {
    const repository = wiring.inventory.inventoryItemRepository;
    const original = repository.save.bind(repository);
    let calls = 0;
    return vi.spyOn(repository, "save").mockImplementation(async (...args) => {
      calls += 1;
      await original(...args);
      if (calls === nth) throw new ConcurrencyError("version moved");
    });
  }

  async function snapshotOf(productId: string) {
    return {
      stock: await rows(productId),
      reservations: (
        await wiring.inventory.inventoryItemRepository.findByProduct(productId, TENANT)
      ).map((item) => item.reservations.map((reservation) => reservation.reference)),
      history: await wiring.inventory.adjustmentLog.list({ first: 50 }, TENANT),
    };
  }

  const cases = [
    {
      name: "adjust",
      path: "/inventory/adjust",
      nth: 1,
      body: (f: { productId: string; variantId: string; warehouseId: string }) => ({
        ...f,
        delta: -2,
        reason: "damaged",
      }),
    },
    {
      name: "receive",
      path: "/inventory/receive",
      nth: 1,
      body: (f: { productId: string; variantId: string; warehouseId: string }) => ({
        ...f,
        quantity: 5,
      }),
    },
    {
      name: "transfer (second leg)",
      path: "/inventory/transfer",
      nth: 2,
      body: (f: { productId: string; variantId: string; warehouseId: string }) => ({
        productId: f.productId,
        variantId: f.variantId,
        sourceWarehouseId: f.warehouseId,
        destinationWarehouseId: "",
        quantity: 2,
      }),
    },
  ] as const;

  for (const scenario of cases) {
    it(`${scenario.name}: a ConcurrencyError at the item save → 409 CONCURRENCY retryable, nothing persisted`, async () => {
      const fixture = await stocked();
      const destination = await registerLocation();
      await wiring.inventory.drainOutbox(); // earlier events delivered: the outbox must stay empty below
      const before = await snapshotOf(fixture.productId);
      const spy = failSaveAfterWriting(scenario.nth);
      try {
        const body = scenario.body(fixture);
        const res = await post(
          scenario.path,
          "destinationWarehouseId" in body
            ? { ...body, destinationWarehouseId: destination }
            : body,
        );

        expect(res.statusCode).toBe(409);
        expect(res.json()).toMatchObject({ code: "CONCURRENCY", retryable: true });
        expect(res.json()).not.toMatchObject({ code: "CONFLICT" });
        expect(spy).toHaveBeenCalledTimes(scenario.nth);
      } finally {
        spy.mockRestore();
      }

      expect(await snapshotOf(fixture.productId)).toEqual(before);
      expect(await wiring.inventory.drainOutbox()).toBe(0);
    });
  }

  it("the same request succeeds once the conflict is gone (the 409 is safe to retry)", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const spy = failSaveAfterWriting(1);
    const failed = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      delta: -2,
    });
    spy.mockRestore();
    expect(failed.statusCode).toBe(409);

    const retried = await post("/inventory/adjust", {
      productId,
      variantId,
      warehouseId,
      delta: -2,
    });
    expect(retried.statusCode).toBe(200);
    expect(await stockOf(productId, variantId, warehouseId)).toMatchObject({ onHand: 8 });
  });
});

describe("POST /inventory/transfer — sent twice", () => {
  it("moves the stock once under one Idempotency-Key, and again under another", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const body = {
      productId,
      variantId,
      sourceWarehouseId: warehouseId,
      destinationWarehouseId: other,
      quantity: 2,
    };
    const moved = async () => (await stockOf(productId, variantId, other))?.onHand;

    const first = await post("/inventory/transfer", body, undefined, `again-${warehouseId}`);
    const second = await post("/inventory/transfer", body, undefined, `again-${warehouseId}`);

    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect(await moved()).toBe(2);
    await post("/inventory/transfer", body, undefined, `new-${warehouseId}`);
    expect(await moved()).toBe(4);
  });
});

describe("POST /inventory/transfer — the answer cannot be stored", () => {
  it("answers the move, runs nothing under the key again, and moves once", async () => {
    const { productId, variantId, warehouseId } = await stocked();
    const other = await registerLocation();
    const body = {
      productId,
      variantId,
      sourceWarehouseId: warehouseId,
      destinationWarehouseId: other,
      quantity: 2,
    };
    unstorable = `unstored-${warehouseId}`;
    oneKeyspace = true;

    const first = await post("/inventory/transfer", body, undefined, unstorable);
    const second = await post("/inventory/transfer", body, undefined, unstorable);
    unstorable = null;
    oneKeyspace = false;

    // The kept claim reads as a broken snapshot: a 500, on which the form keeps its key.
    expect([first.statusCode, second.statusCode]).toEqual([200, 500]);
    expect((await stockOf(productId, variantId, other))?.onHand).toBe(2);
  });
});
