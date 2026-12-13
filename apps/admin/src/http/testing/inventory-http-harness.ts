import { RoleTableAccessControl } from "@platform/auth";
import type {
  AccessControl,
  AuthenticatedIdentity,
  Cache,
  IdempotencyKeyStore,
} from "@platform/contracts";
import type { EventSerializer } from "@platform/domain-events";
import type { ObjectStoragePort } from "@platform/media";
import type { FastifyInstance } from "fastify";
import { InMemoryAuditTrail } from "../../infrastructure/in-memory-audit-trail";
import type { ActorLabelReader } from "../../interfaces/actor-label-reader";
import type { OrderNumberReader } from "../../interfaces/order-number-reader";
import { createAdminHttpApi } from "../server";

/**
 * Real-permission HTTP harness for the stock routes (contracts appendix §8.1/§8.2): the real admin HTTP stack in its
 * in-memory composition, `RoleTableAccessControl`, tokens for admin / operator / viewer / an unknown role, an
 * `expired-token` the authenticator refuses (→ 401), and the persisted in-memory response cache + idempotency claims
 * the "lost response then retry" tests need. Fixtures are created through the API itself, per tenant.
 */
export const NOW = new Date("2026-12-02T10:00:00.000Z");

/** The ids the tokens resolve to (they match the principal ids the history rows carry). */
export const STAFF_IDS = { admin: "staff-1", viewer: "staff-2", operator: "staff-3" } as const;

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 7,
  0, 0, 0, 5, 8, 6, 0, 0, 0,
]);

export interface HarnessOptions {
  /** Supplied by the test (an app file may not import `@platform/domain-events/testing`). */
  readonly serializer: EventSerializer;
  readonly actorLabelReader?: ActorLabelReader;
  readonly orderNumberReader?: OrderNumberReader;
  /** Defaults to the real `RoleTableAccessControl`. */
  readonly accessControl?: AccessControl;
  /** Present ⇒ real image upload works and resolved image urls are produced. */
  readonly objectStorage?: ObjectStoragePort;
  readonly publicMediaBaseUrl?: string;
  /** Defaults to a fixed clock; tests that need ordered history advance it. */
  readonly clock?: () => Date;
}

export interface Fixture {
  readonly productId: string;
  readonly variantIds: string[];
}

export function createInventoryHttpHarness(options: HarnessOptions) {
  const claims = new Set<string>();
  const responseStore = new Map<string, unknown>();
  let counter = 0;
  let idSequence = 0;
  let app: FastifyInstance | undefined;
  const clock = options.clock ?? (() => NOW);
  const auditTrail = new InMemoryAuditTrail();

  const tokens: Readonly<Record<string, AuthenticatedIdentity>> = {
    "admin-token": { id: STAFF_IDS.admin, kind: "staff", roles: ["admin"] },
    "operator-token": { id: STAFF_IDS.operator, kind: "staff", roles: ["operator"] },
    "viewer-token": { id: STAFF_IDS.viewer, kind: "staff", roles: ["viewer"] },
    "unknown-role-token": { id: "staff-8", kind: "staff", roles: ["intern"] },
  };

  async function start(): Promise<void> {
    const cache: Cache = {
      get: <T>(k: string) => Promise.resolve((responseStore.get(k) as T | undefined) ?? null),
      set: (k, v) => {
        responseStore.set(k, JSON.parse(JSON.stringify(v)));
        return Promise.resolve();
      },
      delete: (k) => {
        responseStore.delete(k);
        return Promise.resolve();
      },
      has: (k) => Promise.resolve(responseStore.has(k)),
    };
    const idempotencyKeys: IdempotencyKeyStore = {
      claim: (key) => {
        if (claims.has(key)) return Promise.resolve(null);
        claims.add(key);
        return Promise.resolve({
          key,
          token: "t",
          release: () => Promise.resolve(claims.delete(key)),
        });
      },
    };
    app = await createAdminHttpApi({
      serializer: options.serializer,
      // time-ordered like production's UUIDv7 (D-022): creation order == id order, so sort/keyset tests are meaningful
      idGenerator: {
        generate: () =>
          `00000000-0000-4000-8000-${(idSequence += 1).toString(16).padStart(12, "0")}`,
      },
      clock: { now: clock },
      auditTrail,
      authenticator: { verify: (token) => Promise.resolve(tokens[token] ?? null) },
      accessControl: options.accessControl ?? new RoleTableAccessControl(),
      rateLimiter: {
        consume: () => Promise.resolve({ allowed: true, remaining: 99, retryAfterMs: 0 }),
      },
      idempotencyKeys,
      responseCache: cache,
      ...(options.actorLabelReader === undefined
        ? {}
        : { actorLabelReader: options.actorLabelReader }),
      ...(options.orderNumberReader === undefined
        ? {}
        : { orderNumberReader: options.orderNumberReader }),
      ...(options.objectStorage === undefined ? {} : { objectStorage: options.objectStorage }),
      ...(options.publicMediaBaseUrl === undefined
        ? {}
        : { publicMediaBaseUrl: options.publicMediaBaseUrl }),
    });
  }

  function server(): FastifyInstance {
    if (app === undefined) throw new Error("harness not started");
    return app;
  }

  function headers(token: string, tenant: string, key?: string, contentType?: string) {
    return {
      authorization: `Bearer ${token}`,
      "x-tenant-id": tenant,
      ...(key === undefined ? {} : { "idempotency-key": key }),
      ...(contentType === undefined ? {} : { "content-type": contentType }),
    };
  }

  const post = (
    path: string,
    payload: object | undefined,
    tenant: string,
    token = "admin-token",
    key?: string,
  ) =>
    server().inject({
      method: "POST",
      url: `/api/v1${path}`,
      headers: headers(token, tenant, key),
      ...(payload === undefined ? {} : { payload }),
    });

  const get = (path: string, tenant: string, token = "admin-token") =>
    server().inject({ method: "GET", url: `/api/v1${path}`, headers: headers(token, tenant) });

  async function createProduct(
    tenant: string,
    variantCount = 1,
    tracksInventory = true,
    extra: { readonly productType?: string; readonly tags?: readonly string[] } = {},
  ): Promise<Fixture> {
    counter += 1;
    const created = await post(
      "/products",
      {
        sku: `H-${counter}`,
        name: `Harness ${counter}`,
        slug: `harness-${counter}`,
        ...(extra.productType === undefined ? {} : { productType: extra.productType }),
        ...(extra.tags === undefined ? {} : { tags: [...extra.tags] }),
        variants: Array.from({ length: variantCount }, (_, i) => ({
          sku: `H-${counter}-V${i + 1}`,
          priceAmountMinor: 1000,
          currency: "USD",
        })),
      },
      tenant,
    );
    if (created.statusCode !== 201) throw new Error(`product create failed: ${created.body}`);
    const productId = created.json<{ id: string }>().id;
    const detail = (await get(`/products/${productId}`, tenant)).json<{
      variants: { id: string; sku: string }[];
    }>();
    if (!tracksInventory) {
      for (const variant of detail.variants) {
        const updated = await post(
          `/products/${productId}/variants/${variant.id}`,
          { sku: variant.sku, priceAmountMinor: 1000, currency: "USD", tracksInventory: false },
          tenant,
        );
        if (updated.statusCode !== 200) throw new Error(`variant update failed: ${updated.body}`);
      }
    }
    return { productId, variantIds: detail.variants.map((variant) => variant.id) };
  }

  async function registerLocation(tenant: string): Promise<string> {
    counter += 1;
    const res = await post(
      "/warehouses",
      { code: `H-LOC-${counter}`, name: `Location ${counter}` },
      tenant,
    );
    if (res.statusCode !== 201) throw new Error(`warehouse create failed: ${res.body}`);
    return res.json<{ warehouseId: string }>().warehouseId;
  }

  async function deactivateLocation(tenant: string, warehouseId: string): Promise<void> {
    const res = await post(`/warehouses/${warehouseId}/deactivate`, undefined, tenant);
    if (res.statusCode !== 200) throw new Error(`warehouse deactivate failed: ${res.body}`);
  }

  async function uploadImage(tenant: string): Promise<string> {
    const res = await server().inject({
      method: "POST",
      url: "/api/v1/media/uploads",
      headers: headers("admin-token", tenant, undefined, "image/png"),
      payload: PNG,
    });
    if (res.statusCode !== 201) throw new Error(`upload failed: ${res.body}`);
    return res.json<{ id: string }>().id;
  }

  return {
    claims,
    auditTrail,
    start,
    async stop(): Promise<void> {
      await app?.close();
    },
    post,
    get,
    createProduct,
    registerLocation,
    deactivateLocation,
    uploadImage,
    /** The idempotency claim key the HTTP layer uses for a tenant + client key. */
    claimKey: (tenant: string, key: string): string => `tenant:${tenant}:idem:${key}`,
  };
}

export type InventoryHttpHarness = ReturnType<typeof createInventoryHttpHarness>;
