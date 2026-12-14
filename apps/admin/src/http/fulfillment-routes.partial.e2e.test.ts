import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  AuthenticatedIdentity,
  Authenticator,
  Cache,
  Clock,
  IdempotencyClaim,
  IdempotencyKeyStore,
  RateLimiter,
} from "@platform/contracts";
import { RoleTableAccessControl } from "@platform/auth";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { WiredAdmin } from "../composition";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { fulfillmentRoutes, type FulfillmentDetailDto } from "./fulfillment-routes";
import { createAdminHttpApi } from "./server";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrderWithLines,
  recordTestRefund,
  viewerStaff,
} from "./testing/orders-harness";

/**
 * Wave 3b-1b-2 T2-C — the fulfilment READ routes and the create contract, through the real in-memory graph
 * (`callRoute`: real controllers, guard, use cases) and, where the wire matters (401/403, route table,
 * idempotent replay), through the real Fastify server.
 */
beforeEach(() => {
  expect.hasAssertions();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const LIST = "/orders/:orderId/fulfillments";
const BY_ID = "/fulfillments/:fulfillmentOrderId";
const SINGULAR = "/orders/:orderId/fulfillment";
const NOT_A_FULFILMENT = "00000000-0000-4000-8000-0000000000ff";

const list = (admin: WiredAdmin, orderId: string, principal = adminStaff) =>
  callRoute(fulfillmentRoutes(admin), "GET", LIST, { params: { orderId } }, principal);
const byId = (admin: WiredAdmin, fulfillmentOrderId: string, principal = adminStaff) =>
  callRoute(fulfillmentRoutes(admin), "GET", BY_ID, { params: { fulfillmentOrderId } }, principal);
const create = (
  admin: WiredAdmin,
  orderRef: string,
  items: readonly { productRef: string; quantity: number; orderItemRef?: string }[],
) => callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", { body: { orderRef, items } });
const markShipped = (admin: WiredAdmin, fulfillmentOrderId: string) =>
  callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments/:fulfillmentOrderId/mark-shipped", {
    params: { fulfillmentOrderId },
    body: {},
  });
const codeOf = (response: { body: unknown }): unknown => (response.body as { code?: unknown }).code;
const itemsOf = (response: { body: unknown }) =>
  (response.body as { items: readonly FulfillmentDetailDto[] }).items;

async function open(admin: WiredAdmin, orderRef: string, quantity: number, orderItemRef?: string) {
  const response = await create(admin, orderRef, [
    { productRef: "p-1", quantity, ...(orderItemRef === undefined ? {} : { orderItemRef }) },
  ]);
  expect(response.status).toBe(201);
  return (response.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

describe("GET /orders/:orderId/fulfillments", () => {
  it("is 200 {items: []} for a SUCCESSFUL empty collection (and only then)", async () => {
    const admin = buildOrdersAdmin();
    const { orderId } = await placeTestOrderWithLines(admin, [{ productId: "p-1", quantity: 5 }]);

    const response = await list(admin, orderId);

    expect(response).toEqual({ status: 200, body: { items: [] } });
  });

  it("returns every fulfilment oldest first as DTOs with their quantity class", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const first = await open(admin, orderId, 2, lineRefs[0]);
    const second = await open(admin, orderId, 3, lineRefs[0]);
    expect((await markShipped(admin, first)).status).toBe(200);

    const response = await list(admin, orderId);

    expect(response.status).toBe(200);
    const items = itemsOf(response);
    expect(items.map((item) => item.id)).toEqual([first, second]);
    expect(items.map((item) => item.quantityClass)).toEqual(["shipped", "allocated"]);
    expect(items[0]).toMatchObject({
      orderRef: orderId,
      status: "shipment_dispatched",
      items: [{ productRef: "p-1", quantity: 2, orderItemRef: lineRefs[0] }],
    });
    expect(items.map((item) => item.items[0]?.quantity)).toEqual([2, 3]);
  });

  it("another tenant's order is an empty collection, never someone else's fulfilments", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    await open(admin, orderId, 2, lineRefs[0]);

    const response = await list(admin, orderId, { ...adminStaff, tenantId: "shop-b" });

    expect(response).toEqual({ status: 200, body: { items: [] } });
  });

  it("a failed read passes through (never [] ), a viewer with fulfillment:read reads, a role-less staff is 403", async () => {
    const admin = buildOrdersAdmin();
    const { orderId } = await placeTestOrderWithLines(admin, [{ productId: "p-1", quantity: 5 }]);

    expect((await list(admin, orderId, viewerStaff)).status).toBe(200);
    const roleLess = { ...adminStaff, roles: [] };
    const denied = await list(admin, orderId, roleLess);
    expect(denied.status).toBe(403);
    expect(denied.body).not.toEqual({ items: [] });

    vi.spyOn(admin.fulfillment, "listByOrder").mockResolvedValueOnce({
      status: 503,
      body: { code: "UNAVAILABLE" },
    });
    expect(await list(admin, orderId)).toEqual({ status: 503, body: { code: "UNAVAILABLE" } });
    vi.spyOn(admin.fulfillment, "listByOrder").mockResolvedValueOnce({
      status: 200,
      body: { not: "an array" },
    });
    expect((await list(admin, orderId)).status).toBe(503);
  });
});

describe("GET /fulfillments/:fulfillmentOrderId", () => {
  it("returns the DTO of that fulfilment (tenant-scoped)", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const first = await open(admin, orderId, 2, lineRefs[0]);
    const second = await open(admin, orderId, 3, lineRefs[0]);

    const response = await byId(admin, first);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: first,
      orderRef: orderId,
      quantityClass: "allocated",
      items: [{ productRef: "p-1", quantity: 2 }],
    });
    expect((await byId(admin, second)).body).toMatchObject({ id: second });
  });

  it("another tenant's id, an unknown id and a malformed id are all the same 404", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const id = await open(admin, orderId, 2, lineRefs[0]);
    const spy = vi.spyOn(admin.fulfillment, "getById");

    const foreign = await byId(admin, id, { ...adminStaff, tenantId: "shop-b" });
    const unknown = await byId(admin, NOT_A_FULFILMENT);
    spy.mockClear();
    const malformed = await byId(admin, "not-a-uuid");

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(malformed.status).toBe(404);
    expect(malformed.body).toEqual(unknown.body);
    // The malformed id is answered BEFORE the repository (the id column is a uuid).
    expect(spy).not.toHaveBeenCalled();
  });

  it("without fulfillment:read it is 403, not a 404 or an empty body", async () => {
    const admin = buildOrdersAdmin();
    const response = await byId(admin, NOT_A_FULFILMENT, { ...adminStaff, roles: [] });
    expect(response.status).toBe(403);
  });
});

describe("the singular GET /orders/:orderId/fulfillment is unchanged for old clients", () => {
  it("still answers the NEWEST fulfilment as ONE flat DTO (no list wrapper); 404 when none", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const routes = fulfillmentRoutes(admin);
    expect((await callRoute(routes, "GET", SINGULAR, { params: { orderId } })).status).toBe(404);
    await open(admin, orderId, 2, lineRefs[0]);
    const newest = await open(admin, orderId, 3, lineRefs[0]);

    const response = await callRoute(routes, "GET", SINGULAR, { params: { orderId } });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: newest, orderRef: orderId });
    expect(response.body).not.toHaveProperty("items.0.items");
    expect((response.body as FulfillmentDetailDto).items).toEqual([
      expect.objectContaining({ quantity: 3 }),
    ]);
  });

  it("the route table registers the plural and the singular as distinct literals (no shadowing)", () => {
    const routes = fulfillmentRoutes(buildOrdersAdmin());
    const gets = routes.filter((route) => route.method === "GET").map((route) => route.path);
    expect(gets).toEqual(expect.arrayContaining([LIST, SINGULAR, BY_ID]));
    expect(new Set(gets).size).toBe(gets.length);
    for (const path of [LIST, BY_ID]) {
      expect(
        routes.find((route) => route.method === "GET" && route.path === path)?.permission,
      ).toBe("fulfillment:read");
    }
  });
});

describe("POST /fulfillments — the creation result is a contract", () => {
  it("201 { fulfillmentOrderId, status } and that id is the row the list route returns", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);

    const response = await create(admin, orderId, [
      { productRef: "p-1", quantity: 2, orderItemRef: lineRefs[0] as string },
    ]);

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ fulfillmentOrderId: expect.any(String), status: "created" });
    const { fulfillmentOrderId } = response.body as { fulfillmentOrderId: string };
    expect(itemsOf(await list(admin, orderId)).map((item) => item.id)).toEqual([
      fulfillmentOrderId,
    ]);
  });

  it("every refusal is a 409 with its own code and writes nothing", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: false });
    const { orderId } = await placeTestOrderWithLines(admin, [{ productId: "p-1", quantity: 5 }]);
    const countRows = async () => itemsOf(await list(admin, orderId)).length;

    // off: first subset ok, a second consuming create is PARTIAL_FULFILLMENT_DISABLED, 5 is OVER_FULFILLMENT
    expect((await create(admin, orderId, [{ productRef: "p-1", quantity: 2 }])).status).toBe(201);
    const disabled = await create(admin, orderId, [{ productRef: "p-1", quantity: 1 }]);
    expect([disabled.status, codeOf(disabled)]).toEqual([409, "PARTIAL_FULFILLMENT_DISABLED"]);
    const over = await create(admin, orderId, [{ productRef: "p-1", quantity: 5 }]);
    expect([over.status, codeOf(over)]).toEqual([409, "OVER_FULFILLMENT"]);
    expect(await countRows()).toBe(1);

    // ORDER_NOT_OPEN is decided under the Orders row lock, which the in-memory graph does not have: it is
    // pinned by create-fulfillment.use-case.test (409) and the gated prisma-create-fulfillment I3.

    // a fully refunded order (route layer)
    const refunded = await placeTestOrderWithLines(admin, [{ productId: "p-1", quantity: 1 }]);
    await recordTestRefund(admin, refunded.orderId, 1000);
    const refundedCreate = await create(admin, refunded.orderId, [
      { productRef: "p-1", quantity: 1 },
    ]);
    expect([refundedCreate.status, codeOf(refundedCreate)]).toEqual([409, "PAYMENT_REFUNDED"]);
    expect(itemsOf(await list(admin, refunded.orderId))).toEqual([]);
  });

  it("LEGACY_FULFILMENT_AMBIGUOUS: an unattributable old shipped item blocks that product", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 3 },
      { productId: "p-1", quantity: 2 },
    ]);
    const shipped = await open(admin, orderId, 3, lineRefs[0]);
    expect((await markShipped(admin, shipped)).status).toBe(200);
    // What old code wrote: the shipped item carries NO order-line ref.
    const listed = await admin.fulfillment.listByOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
    });
    const [legacy] = listed.body as readonly FulfillmentOrder[];
    const stored = legacy?.items as unknown as { productRef: unknown; quantity: number }[];
    stored[0] = { productRef: stored[0]?.productRef, quantity: 3 };

    const response = await create(admin, orderId, [
      { productRef: "p-1", quantity: 1, orderItemRef: lineRefs[1] as string },
    ]);

    expect([response.status, codeOf(response)]).toEqual([409, "LEGACY_FULFILMENT_AMBIGUOUS"]);
    expect(itemsOf(await list(admin, orderId))).toHaveLength(1);
  });
});

describe("OLD client payloads against the new API (wire safety)", () => {
  it("a ref-less whole-order POST resolves the one line uniquely and stores the canonical refs", async () => {
    const admin = buildOrdersAdmin();
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);

    const response = await create(admin, orderId, [{ productRef: "p-1", quantity: 5 }]);

    expect(response.status).toBe(201);
    const [stored] = itemsOf(await list(admin, orderId));
    expect(stored?.items).toEqual([
      expect.objectContaining({ productRef: "p-1", quantity: 5, orderItemRef: lineRefs[0] }),
    ]);
  });

  it("a whole-order POST that no longer fits is an honest 409 and ZERO rows are written", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    await open(admin, orderId, 2, lineRefs[0]);
    const before = itemsOf(await list(admin, orderId));

    const response = await create(admin, orderId, [{ productRef: "p-1", quantity: 5 }]);

    expect([response.status, codeOf(response)]).toEqual([409, "OVER_FULFILLMENT"]);
    expect(itemsOf(await list(admin, orderId))).toEqual(before);
  });

  it("an ambiguous ref-less item (two lines of one product) is a 422 with field detail, never a guess", async () => {
    const admin = buildOrdersAdmin();
    const { orderId } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 3 },
      { productId: "p-1", quantity: 2 },
    ]);

    const response = await create(admin, orderId, [{ productRef: "p-1", quantity: 1 }]);

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toMatch(/items/);
    expect(itemsOf(await list(admin, orderId))).toEqual([]);
  });
});

describe("over real HTTP (auth, permission, idempotent replay)", () => {
  const clock: Clock = { now: () => new Date("2026-12-14T00:00:00.000Z") };
  const identities: Readonly<Record<string, AuthenticatedIdentity>> = {
    admin: { id: "staff-1", kind: "staff", roles: ["admin"] },
    nobody: { id: "staff-2", kind: "staff", roles: [] },
  };
  const headersOf = (token: string, tenant = "t-1") => ({
    authorization: `Bearer ${token}`,
    "x-tenant-id": tenant,
    "content-type": "application/json",
  });
  let app: FastifyInstance;

  beforeAll(async () => {
    const claims = new Set<string>();
    const store = new Map<string, unknown>();
    const cache: Cache = {
      get: async <T>(key: string) => (store.get(key) as T | undefined) ?? null,
      set: async (key, value) => void store.set(key, JSON.parse(JSON.stringify(value))),
      delete: async (key) => void store.delete(key),
      has: async (key) => store.has(key),
    };
    const idempotencyKeys: IdempotencyKeyStore = {
      claim: async (key): Promise<IdempotencyClaim | null> => {
        if (claims.has(key)) return null;
        claims.add(key);
        return { key, token: "t", release: async () => claims.delete(key) };
      },
    };
    const rateLimiter: RateLimiter = {
      consume: async () => ({ allowed: true, remaining: 99, retryAfterMs: 0 }),
    };
    const authenticator: Authenticator = { verify: async (token) => identities[token] ?? null };
    app = await createAdminHttpApi({
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock,
      // The real role table: a role-less staff member holds no permission (the default allows all).
      accessControl: new RoleTableAccessControl(),
      auditTrail: new InMemoryAuditTrail(),
      authenticator,
      rateLimiter,
      idempotencyKeys,
      responseCache: cache,
      partialFulfillmentEnabled: true,
    });
  });
  afterAll(async () => {
    await app.close();
  });

  async function placeOrder(): Promise<string> {
    const placed = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: headersOf("admin"),
      payload: {
        customerRef: "customer-1",
        currency: "USD",
        items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1999, quantity: 5 }],
        shippingAddress: { line1: "1 Main St", city: "Town", postalCode: "12345", country: "US" },
      },
    });
    expect(placed.statusCode).toBe(201);
    return placed.json().orderId as string;
  }

  it("401 without a token, 403 without fulfillment:read on BOTH new routes", async () => {
    for (const url of [
      "/api/v1/orders/some-order/fulfillments",
      `/api/v1/fulfillments/${NOT_A_FULFILMENT}`,
    ]) {
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const denied = await app.inject({ method: "GET", url, headers: headersOf("nobody") });
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).not.toEqual({ items: [] });
    }
  });

  it("create → 201 id; the same Idempotency-Key replays the SAME id and writes ONE row; list and by-id agree", async () => {
    const orderId = await placeOrder();
    const post = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/fulfillments",
        headers: { ...headersOf("admin"), "idempotency-key": "partial-create-key-0001" },
        payload: { orderRef: orderId, items: [{ productRef: "p-1", quantity: 2 }] },
      });

    const first = await post();
    const replay = await post();

    expect(first.statusCode).toBe(201);
    const { fulfillmentOrderId } = first.json() as { fulfillmentOrderId: string; status: string };
    expect(first.json()).toEqual({ fulfillmentOrderId: expect.any(String), status: "created" });
    expect(replay.json()).toEqual(first.json());
    const listed = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${orderId}/fulfillments`,
      headers: headersOf("admin"),
    });
    expect(listed.statusCode).toBe(200);
    expect((listed.json() as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([
      fulfillmentOrderId,
    ]);
    const one = await app.inject({
      method: "GET",
      url: `/api/v1/fulfillments/${fulfillmentOrderId}`,
      headers: headersOf("admin"),
    });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({ id: fulfillmentOrderId, orderRef: orderId });
    const foreign = await app.inject({
      method: "GET",
      url: `/api/v1/fulfillments/${fulfillmentOrderId}`,
      headers: headersOf("admin", "t-2"),
    });
    expect(foreign.statusCode).toBe(404);
    const malformed = await app.inject({
      method: "GET",
      url: "/api/v1/fulfillments/not-a-uuid",
      headers: headersOf("admin"),
    });
    expect(malformed.statusCode).toBe(404);
  });
});
