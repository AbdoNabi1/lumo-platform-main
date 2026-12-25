import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { RoleTableAccessControl } from "@platform/auth";
import type {
  AuthenticatedIdentity,
  Authenticator,
  Cache,
  Clock,
  IdempotencyClaim,
  IdempotencyKeyStore,
  RateLimiter,
} from "@platform/contracts";
import { JsonEventSerializer } from "@platform/domain-events";
import type * as InventoryModule from "@platform/inventory";
import type { WiredInventory } from "@platform/inventory";
import type * as ReturnsModule from "@platform/returns";
import type { ReturnStockPort, WiredReturns } from "@platform/returns";
import { readNoRefunds, ScriptedPaymentsPort } from "@platform/returns/testing";
import type * as CompositionModule from "../composition";
import type { AdminWiringDeps, WiredAdmin } from "../composition";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { createAdminHttpApi } from "./server";
import { adminStaff, HARNESS_TENANT, placeTestOrderWithLines } from "./testing/orders-harness";
import { controllerDriver, seedSingleVariantProduct } from "./testing/seed-catalog";
import { controllerStockDriver, seedStock } from "./testing/seed-stock";

/** The graph `createAdminHttpApi` builds, remembered so fixtures seed the very stores the HTTP routes use. */
const wiring = vi.hoisted(() => ({
  admin: undefined as unknown as WiredAdmin,
  inventory: undefined as unknown as WiredInventory,
  returns: undefined as unknown as WiredReturns,
}));
vi.mock("@platform/returns", async (importOriginal) => {
  const actual = await importOriginal<typeof ReturnsModule>();
  return {
    ...actual,
    wireReturns: (deps: Parameters<typeof actual.wireReturns>[0]) => {
      wiring.returns = actual.wireReturns(deps);
      return wiring.returns;
    },
  };
});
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
vi.mock("../composition", async (importOriginal) => {
  const actual = await importOriginal<typeof CompositionModule>();
  return {
    ...actual,
    wireAdmin: (deps: AdminWiringDeps) => {
      wiring.admin = actual.wireAdmin(deps);
      return wiring.admin;
    },
  };
});

const clock: Clock = { now: () => new Date("2026-07-05T00:00:00.000Z") };

const IDENTITIES: Readonly<Record<string, AuthenticatedIdentity>> = {
  admin: { id: "staff-admin", kind: "staff", roles: ["admin"] },
  operator: { id: "staff-op", kind: "staff", roles: ["operator"] },
  viewer: { id: "staff-viewer", kind: "staff", roles: ["viewer"] },
};

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}
interface SendOptions {
  readonly token?: "admin" | "operator" | "viewer";
  readonly key?: string;
  readonly tenant?: string;
}

const apps: FastifyInstance[] = [];

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** The admin API with the response cache and idempotency claims ENABLED, over the real role table. */
async function boot(extra: Partial<AdminWiringDeps> = {}) {
  const cacheStore = new Map<string, unknown>();
  const claims = new Set<string>();
  const cache: Cache = {
    get: <T>(k: string) => Promise.resolve((cacheStore.get(k) as T | undefined) ?? null),
    set: (k, v) => {
      cacheStore.set(k, JSON.parse(JSON.stringify(v)));
      return Promise.resolve();
    },
    delete: (k) => {
      cacheStore.delete(k);
      return Promise.resolve();
    },
    has: (k) => Promise.resolve(cacheStore.has(k)),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: (key): Promise<IdempotencyClaim | null> => {
      if (claims.has(key)) return Promise.resolve(null);
      claims.add(key);
      return Promise.resolve({
        key,
        token: "t",
        release: () => Promise.resolve(claims.delete(key)),
      });
    },
  };
  const rateLimiter: RateLimiter = {
    consume: () => Promise.resolve({ allowed: true, remaining: 99, retryAfterMs: 0 }),
  };
  const authenticator: Authenticator = {
    verify: (token) => Promise.resolve(IDENTITIES[token] ?? null),
  };
  const auditTrail = new InMemoryAuditTrail();
  const app = await createAdminHttpApi({
    serializer: new JsonEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock,
    auditTrail,
    accessControl: new RoleTableAccessControl(),
    authenticator,
    rateLimiter,
    idempotencyKeys,
    responseCache: cache,
    ...extra,
  });
  apps.push(app);
  const send = async (
    method: "GET" | "POST",
    url: string,
    payload?: unknown,
    options: SendOptions = {},
  ): Promise<Reply> => {
    const response = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: {
        authorization: `Bearer ${options.token ?? "operator"}`,
        "x-tenant-id": options.tenant ?? HARNESS_TENANT,
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
        ...(options.key === undefined ? {} : { "idempotency-key": options.key }),
      },
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    });
    return { status: response.statusCode, body: response.json() as Record<string, unknown> };
  };
  return { send, cacheStore, auditTrail };
}

type Harness = Awaited<ReturnType<typeof boot>>;

/**
 * An order of one variant line (quantity 2), walked over HTTP to `inspection_completed`. `shipped[i]` units are
 * recorded as deducted (`order_shipment`) from the i-th stock location. `discardLine` adds a second line of one unit
 * of another product (never shipped), so one decision can mix a restock with a non-stock disposition.
 */
async function inspected(
  h: Harness,
  shipped: readonly number[] = [],
  { discardLine = false }: { readonly discardLine?: boolean } = {},
) {
  const product = await seedSingleVariantProduct(
    controllerDriver(wiring.admin.publicReads.products, HARNESS_TENANT),
    "SKU-ACCEPT-1",
    1000,
    "EGP",
  );
  const locations: string[] = [];
  for (let i = 0; i < Math.max(1, shipped.length); i += 1) {
    locations.push(
      await seedStock(controllerStockDriver(wiring.admin.inventory, adminStaff, HARNESS_TENANT), {
        productId: product.productId,
        variantId: product.variantId,
        quantity: 5,
        locationCode: `LOC-${i}`,
      }),
    );
  }
  const second = discardLine
    ? await seedSingleVariantProduct(
        controllerDriver(wiring.admin.publicReads.products, HARNESS_TENANT),
        "SKU-ACCEPT-2",
        500,
        "EGP",
      )
    : undefined;
  const { orderId, lineRefs } = await placeTestOrderWithLines(wiring.admin, [
    { productId: product.productId, quantity: 2, variantRef: product.variantId },
    ...(second === undefined
      ? []
      : [{ productId: second.productId, quantity: 1, variantRef: second.variantId }]),
  ]);
  const line = lineRefs[0] ?? "";
  const other = lineRefs[1] ?? "";
  const rows = await wiring.inventory.inventoryItemRepository.findByProduct(
    product.productId,
    HARNESS_TENANT,
  );
  const items: string[] = [];
  for (const [i, units] of shipped.entries()) {
    const warehouseId = locations[i] ?? "";
    const row = rows.find((candidate) => candidate.warehouseId.toString() === warehouseId);
    if (row === undefined) throw new Error("fixture: no stock row");
    items.push(row.id.toString());
    const claimed = await wiring.inventory.adjustmentLog.claimOrderShipment(
      {
        id: crypto.randomUUID(),
        tenantId: HARNESS_TENANT,
        itemId: row.id.toString(),
        productRef: product.productId,
        variantRef: product.variantId,
        warehouseId,
        kind: "order_shipment",
        reason: "correction",
        delta: -units,
        onHandAfter: 5 - units,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef: orderId,
        fulfillmentOrderId: crypto.randomUUID(),
      },
      HARNESS_TENANT,
      undefined,
    );
    if (!claimed) throw new Error("fixture: shipment not claimed");
  }
  const created = await h.send("POST", "/returns", {
    orderRef: orderId,
    items: [
      { orderItemRef: line, quantity: 2, reasonCode: "defective" },
      ...(discardLine ? [{ orderItemRef: other, quantity: 1, reasonCode: "defective" }] : []),
    ],
  });
  expect(created.status).toBe(201);
  const returnId = created.body.returnId as string;
  const step = async (path: string, body: unknown): Promise<Reply> => {
    const reply = await h.send("POST", `/returns/${returnId}/${path}`, body);
    expect([path, reply.status]).toEqual([path, 200]);
    return reply;
  };
  await step("decision", { approved: true });
  await step("rma", { rmaNumber: "RMA-1" });
  await step("mark-received", {});
  let inspection = await step("inspection", {
    itemRef: line,
    passed: true,
    confirmedQuantity: 2,
  });
  if (discardLine) {
    inspection = await step("inspection", { itemRef: other, passed: true, confirmedQuantity: 1 });
  }
  const onHand = async (): Promise<number> => {
    const current = await wiring.inventory.inventoryItemRepository.findByProduct(
      product.productId,
      HARNESS_TENANT,
    );
    return current.reduce((total, row) => total + row.stockLevel.onHand, 0);
  };
  return {
    orderId,
    line,
    other,
    returnId,
    version: inspection.body.version as number,
    items,
    locations,
    onHand,
  };
}

const accept = (
  h: Harness,
  returnId: string,
  body: unknown,
  options: SendOptions = {},
): Promise<Reply> => h.send("POST", `/returns/${returnId}/accept-decision`, body, options);

const decide = (
  line: string,
  disposition = "restock",
  extra: { itemId?: string; expectedVersion?: number } = {},
) => ({
  items: [
    {
      orderItemRef: line,
      disposition,
      ...(extra.itemId === undefined ? {} : { itemId: extra.itemId }),
    },
  ],
  ...(extra.expectedVersion === undefined ? {} : { expectedVersion: extra.expectedVersion }),
});

async function stored(h: Harness, orderId: string) {
  const listed = await h.send("GET", `/orders/${orderId}/returns`);
  expect(listed.status).toBe(200);
  const items = listed.body.items as { status: string; version: number }[];
  return { status: items[0]?.status, version: items[0]?.version };
}

describe("POST /returns/:returnId/accept-decision over HTTP with the response cache enabled", () => {
  it("a fresh decision is 200 with the explicit shortfall per line; the same request with the same key is 200 replay:true with the same shortfall and moves nothing", async () => {
    const h = await boot();
    const f = await inspected(h);
    const body = decide(f.line, "restock", { expectedVersion: f.version });

    const fresh = await accept(h, f.returnId, body, { key: "k-1" });
    const line = {
      orderItemRef: f.line,
      disposition: "restock",
      requestedQuantity: 2,
      appliedQuantity: 0,
      shortfall: 2,
      outcome: "no_recorded_deduction",
      itemId: null,
      warehouseId: null,
    };
    expect(fresh.status).toBe(200);
    expect(fresh.body).toEqual({
      returnId: f.returnId,
      status: "items_accepted",
      version: f.version + 1,
      replay: false,
      lines: [line],
    });

    const again = await accept(h, f.returnId, body, { key: "k-1" });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ...fresh.body, replay: true });
    expect(await f.onHand()).toBe(5);
  });

  it("a decision that asks for no stock has shortfall 0 on the fresh answer and on the replay", async () => {
    const h = await boot();
    const f = await inspected(h, [2]);
    const fresh = await accept(h, f.returnId, decide(f.line, "discard"));
    const again = await accept(h, f.returnId, decide(f.line, "discard"));
    for (const reply of [fresh, again]) {
      expect(reply.status).toBe(200);
      expect(reply.body.lines).toEqual([
        expect.objectContaining({
          outcome: "no_stock_effect",
          requestedQuantity: 2,
          appliedQuantity: 0,
          shortfall: 0,
        }),
      ]);
    }
    expect([fresh.body.replay, again.body.replay]).toEqual([false, true]);
    expect(await f.onHand()).toBe(5);
  });

  it("the same key with a DIFFERENT intent is 409 RETURN_DECISION_CONFLICT, never a cached 200; a pre-populated cache entry under the key is ignored", async () => {
    const h = await boot();
    const f = await inspected(h);
    h.cacheStore.set(`tenant:${HARNESS_TENANT}:idem:k-foreign`, {
      status: 200,
      body: { returnId: "someone-else", replay: false },
    });
    const first = await accept(h, f.returnId, decide(f.line), { key: "k-foreign" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ returnId: f.returnId, status: "items_accepted" });

    const changed = await accept(h, f.returnId, decide(f.line, "discard"), { key: "k-foreign" });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({
      code: "RETURN_DECISION_CONFLICT",
      details: { returnId: f.returnId },
    });
  });

  it("two warehouses: RESTOCK_LOCATION_REQUIRED carries the candidates; the chosen row is capped with its shortfall, replays with it, and another warehouse is 409", async () => {
    const h = await boot();
    const f = await inspected(h, [1, 1]);
    const [first, second] = f.items;

    const unchosen = await accept(h, f.returnId, decide(f.line), { key: "k-loc" });
    expect(unchosen.status).toBe(409);
    expect(unchosen.body).toMatchObject({
      code: "RESTOCK_LOCATION_REQUIRED",
      details: { lines: [{ orderItemRef: f.line }] },
    });
    const candidates = (
      unchosen.body.details as { lines: { candidates: { itemId: string }[] }[] }
    ).lines[0]?.candidates.map((c) => c.itemId);
    expect(candidates?.slice().sort()).toEqual(f.items.slice().sort());
    expect(await stored(h, f.orderId)).toEqual({
      status: "inspection_completed",
      version: f.version,
    });

    // the refusal was not pinned to the key
    const chosen = decide(f.line, "restock", { itemId: first ?? "", expectedVersion: f.version });
    const fresh = await accept(h, f.returnId, chosen, { key: "k-loc" });
    expect(fresh.status).toBe(200);
    expect(fresh.body.lines).toEqual([
      {
        orderItemRef: f.line,
        disposition: "restock",
        requestedQuantity: 2,
        appliedQuantity: 1,
        shortfall: 1,
        outcome: "capped",
        itemId: first,
        warehouseId: f.locations[0],
      },
    ]);
    const replay = await accept(h, f.returnId, chosen, { key: "k-loc" });
    expect(replay.body).toEqual({ ...fresh.body, replay: true });

    const moved = await accept(h, f.returnId, decide(f.line, "restock", { itemId: second ?? "" }), {
      key: "k-loc",
    });
    expect(moved.status).toBe(409);
    expect(moved.body).toMatchObject({ code: "RETURN_DECISION_CONFLICT" });
    expect(await f.onHand()).toBe(11);
  });

  it("two concurrent accepts of the same return make ONE decision: both 200, exactly one replay, stock moved once", async () => {
    const h = await boot();
    const f = await inspected(h, [2]);
    const body = decide(f.line, "restock", { expectedVersion: f.version });
    const [a, b] = await Promise.all([
      accept(h, f.returnId, body, { key: "k-race" }),
      accept(h, f.returnId, body, { key: "k-race" }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.replay, b.body.replay].sort()).toEqual([false, true]);
    expect(a.body.lines).toEqual(b.body.lines);
    expect(await f.onHand()).toBe(7);
  });

  it("after the resolution and close, the ORIGINAL request (same expectedVersion) is still 200 replay:true; a stale expectedVersion on a NEW decision is 409 RETURN_STALE", async () => {
    const h = await boot();
    const f = await inspected(h, [2]);
    const stale = await accept(
      h,
      f.returnId,
      decide(f.line, "restock", { expectedVersion: f.version - 1 }),
    );
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: "RETURN_STALE",
      details: { currentVersion: f.version, currentStatus: "inspection_completed" },
    });

    const original = decide(f.line, "restock", { expectedVersion: f.version });
    const fresh = await accept(h, f.returnId, original, { key: "k-close" });
    expect(fresh.status).toBe(200);
    const resolved = await h.send("POST", `/returns/${f.returnId}/resolution`, {
      outcome: "replacement",
    });
    expect(resolved.status).toBe(200);
    const closed = await h.send("POST", `/returns/${f.returnId}/transitions`, {
      toStatus: "closed",
    });
    expect(closed.status).toBe(200);

    const late = await accept(h, f.returnId, original, { key: "k-close" });
    expect(late.status).toBe(200);
    expect(late.body).toMatchObject({ replay: true, status: "closed", lines: fresh.body.lines });
    expect(await f.onHand()).toBe(7);
  });

  it("a pending shipment is a retryable 409 that is not pinned to the key: the same request succeeds once the stock is settled", async () => {
    const fulfilmentId = "00000000-0000-4000-8000-0000000000f1";
    let attempts = 0;
    const h = await boot({
      wrapReturnStockPort: (real: ReturnStockPort): ReturnStockPort => ({
        preview: (request, tx) => real.preview(request, tx),
        apply: (request, tx) =>
          (attempts += 1) === 1
            ? Promise.resolve({
                ok: false,
                refusal: { code: "SHIPMENT_STOCK_PENDING", fulfilmentIds: [fulfilmentId] },
              })
            : real.apply(request, tx),
      }),
    });
    const f = await inspected(h, [2]);
    const pending = await accept(h, f.returnId, decide(f.line), { key: "k-pending" });
    expect(pending.status).toBe(409);
    expect(pending.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      retryable: true,
      details: { fulfilmentIds: [fulfilmentId] },
    });
    const settled = await accept(h, f.returnId, decide(f.line), { key: "k-pending" });
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ replay: false, status: "items_accepted" });
    expect(await f.onHand()).toBe(7);
  });

  it("a malformed stock answer is an error, not a success: the stock it wrote and the return are rolled back", async () => {
    let attempts = 0;
    const h = await boot({
      wrapReturnStockPort: (real: ReturnStockPort): ReturnStockPort => ({
        preview: (request, tx) => real.preview(request, tx),
        apply: async (request, tx) => {
          const answer = await real.apply(request, tx);
          if ((attempts += 1) > 1 || !answer.ok) return answer;
          return { ok: true, lines: answer.lines.map((l) => ({ ...l, appliedQuantity: 99 })) };
        },
      }),
    });
    const f = await inspected(h, [2]);
    const broken = await accept(h, f.returnId, decide(f.line), { key: "k-bad" });
    expect(broken.status).toBe(500);
    expect(broken.body).not.toHaveProperty("lines");
    expect(await f.onHand()).toBe(5);
    expect(await stored(h, f.orderId)).toEqual({
      status: "inspection_completed",
      version: f.version,
    });
    const retried = await accept(h, f.returnId, decide(f.line), { key: "k-bad" });
    expect(retried.status).toBe(200);
    expect(await f.onHand()).toBe(7);
  });

  it("the actor and tenant come from the authenticated request: a viewer is 403, another tenant is 404, body identities are ignored, bad shapes are 422, legacy /accept refuses", async () => {
    const h = await boot();
    const f = await inspected(h);
    expect((await accept(h, f.returnId, decide(f.line), { token: "viewer" })).status).toBe(403);
    expect((await accept(h, f.returnId, decide(f.line), { tenant: "shop-b" })).status).toBe(404);
    for (const body of [
      decide(f.line, "burn"),
      decide(f.line, "restock", { itemId: "not-a-uuid" }),
      decide(f.line, "restock", { expectedVersion: -1 }),
      { items: [] },
      {},
    ]) {
      expect((await accept(h, f.returnId, body)).status).toBe(422);
    }
    const legacy = await h.send("POST", `/returns/${f.returnId}/accept`, decide(f.line));
    expect(legacy.status).toBe(409);
    expect(legacy.body).toMatchObject({ code: "UPDATE_REQUIRED" });
    expect(await stored(h, f.orderId)).toEqual({
      status: "inspection_completed",
      version: f.version,
    });

    const accepted = await accept(h, f.returnId, {
      ...decide(f.line),
      actorId: "forged",
      tenantId: "shop-b",
    });
    expect(accepted.status).toBe(200);
    const row = await wiring.admin.returns.getByOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderRef: f.orderId,
    });
    expect((row.body as { acceptDecision?: { actorId: string } }).acceptDecision?.actorId).toBe(
      "staff-op",
    );
  });
});

interface ReturnView {
  readonly status: string;
  readonly acceptDecision: unknown;
  readonly items: readonly { readonly orderItemRef: string; readonly outcome: unknown }[];
}

/** The order's one return as the plural list and as the singular read show it. */
async function reads(h: Harness, orderId: string): Promise<readonly ReturnView[]> {
  const list = await h.send("GET", `/orders/${orderId}/returns`, undefined, { token: "viewer" });
  const single = await h.send("GET", `/orders/${orderId}/return`, undefined, { token: "viewer" });
  expect([list.status, single.status]).toEqual([200, 200]);
  return [(list.body.items as ReturnView[])[0] as ReturnView, single.body as unknown as ReturnView];
}

const byLine = (view: ReturnView) =>
  Object.fromEntries(view.items.map((item) => [item.orderItemRef, item.outcome]));

describe("the stored accept decision on the return reads", () => {
  it("is null before the decision; after it both reads show who, when and the accept answer's per-line numbers, still after resolution and close", async () => {
    const h = await boot();
    const f = await inspected(h, [1], { discardLine: true });
    for (const view of await reads(h, f.orderId)) {
      expect(view.acceptDecision).toBeNull();
      expect(byLine(view)).toEqual({ [f.line]: null, [f.other]: null });
    }

    const accepted = await accept(h, f.returnId, {
      items: [
        { orderItemRef: f.line, disposition: "restock" },
        { orderItemRef: f.other, disposition: "discard" },
      ],
    });
    expect(accepted.status).toBe(200);
    const answered = accepted.body.lines as (Record<string, unknown> & { orderItemRef: string })[];
    const expected = Object.fromEntries(
      answered.map(({ orderItemRef, disposition: _disposition, ...numbers }) => [
        orderItemRef,
        numbers,
      ]),
    );
    expect(expected[f.line]).toMatchObject({
      requestedQuantity: 2,
      appliedQuantity: 1,
      shortfall: 1,
      outcome: "capped",
    });
    expect(expected[f.other]).toEqual({
      requestedQuantity: 1,
      appliedQuantity: 0,
      shortfall: 0,
      outcome: "no_stock_effect",
      itemId: null,
      warehouseId: null,
    });

    const shown = async (status: string) => {
      for (const view of await reads(h, f.orderId)) {
        expect(view.status).toBe(status);
        expect(view.acceptDecision).toEqual({
          actorId: "staff-op",
          decidedAt: "2026-07-05T00:00:00.000Z",
        });
        expect(byLine(view)).toEqual(expected);
        // the submitted intent is the domain's replay proof, not part of the read
        expect(JSON.stringify(view)).not.toContain("intent");
      }
    };
    await shown("items_accepted");

    const resolved = await h.send("POST", `/returns/${f.returnId}/resolution`, {
      outcome: "replacement",
    });
    expect(resolved.status).toBe(200);
    const closed = await h.send("POST", `/returns/${f.returnId}/transitions`, {
      toStatus: "closed",
    });
    expect(closed.status).toBe(200);
    await shown("closed");
  });

  it("an accepted return recorded without a decision reads null on both: no result is invented", async () => {
    const h = await boot();
    const f = await inspected(h, [2]);
    const record = await wiring.returns.repository.findById(f.returnId, HARNESS_TENANT);
    if (record === null) throw new Error("fixture: no return");
    // the pre-wave shape: the status says accepted, the decision column says nothing
    record.transition("items_accepted", crypto.randomUUID(), clock.now());
    await wiring.returns.repository.save(record, HARNESS_TENANT);

    for (const view of await reads(h, f.orderId)) {
      expect(view.status).toBe("items_accepted");
      expect(view.acceptDecision).toBeNull();
      expect(byLine(view)).toEqual({ [f.line]: null });
    }
  });
});

/** A booted API with a recording Payments port and one return already at `items_accepted` (non-stock decision). */
async function accepted() {
  const refunds: unknown[][] = [];
  const h = await boot({
    paymentsPort: {
      readRefunds: readNoRefunds,
      requestRefund: (...args) => {
        refunds.push(args);
        return Promise.resolve({ state: "completed" });
      },
    },
  });
  const f = await inspected(h);
  expect((await accept(h, f.returnId, decide(f.line, "discard"))).status).toBe(200);
  const resolve = (body: unknown, options: SendOptions = {}) =>
    h.send("POST", `/returns/${f.returnId}/resolution`, body, options);
  const decisions = (permission: string) =>
    h.auditTrail
      .snapshot()
      .filter((entry) => entry.permission === permission)
      .map((entry) => `${entry.principalId}:${entry.decision}`);
  return { h, f, refunds, resolve, decisions };
}

const REFUND = { outcome: "refund", amountMinor: 1000, currency: "EGP" };
const cacheKey = (key: string) => `tenant:${HARNESS_TENANT}:idem:${key}`;

describe("POST /returns/:returnId/resolution: live refund authority, off the response cache", () => {
  it("a pre-populated cached success never answers an operator's refund: audited 403, no decision, no Payments call", async () => {
    const { h, f, refunds, resolve, decisions } = await accepted();
    h.cacheStore.set(cacheKey("k-refund"), {
      status: 200,
      body: { returnId: f.returnId, status: "refund_requested" },
    });
    const reply = await resolve(REFUND, { token: "operator", key: "k-refund" });
    expect(reply.status).toBe(403);
    expect(reply.body).toMatchObject({ code: "FORBIDDEN" });
    expect(decisions("payments:refund")).toEqual(["staff-op:deny"]);
    expect(refunds).toEqual([]);
    expect(await stored(h, f.orderId)).toMatchObject({ status: "items_accepted" });
  });

  it("an operator reusing the key of an admin's successful refund is refused, never replayed the admin's 200", async () => {
    const { f, refunds, resolve, decisions } = await accepted();
    const paid = await resolve(REFUND, { token: "admin", key: "k-shared" });
    expect(paid.status).toBe(200);
    const reply = await resolve(REFUND, { token: "operator", key: "k-shared" });
    expect(reply.status).toBe(403);
    expect(decisions("payments:refund")).toEqual(["staff-admin:allow", "staff-op:deny"]);
    expect(refunds).toEqual([
      [expect.any(String), 1000, "EGP", `${f.returnId}:refund`, HARNESS_TENANT],
    ]);
  });

  it("a cached denial never answers an authorized admin: the same key gets the live, authorized result", async () => {
    const { h, f, refunds, resolve } = await accepted();
    expect((await resolve(REFUND, { token: "operator", key: "k-denied" })).status).toBe(403);
    h.cacheStore.set(cacheKey("k-denied"), { status: 403, body: { code: "FORBIDDEN" } });
    const reply = await resolve(REFUND, { token: "admin", key: "k-denied" });
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ returnId: f.returnId, status: "refund_requested" });
    expect(refunds).toHaveLength(1);
  });

  it.each(["replacement", "repair"])(
    "a %s is not money: an operator resolves it on returns:resolution alone, and no cached answer stands in",
    async (outcome) => {
      const { h, f, refunds, resolve, decisions } = await accepted();
      h.cacheStore.set(cacheKey("k-free"), { status: 403, body: { code: "FORBIDDEN" } });
      const reply = await resolve({ outcome }, { token: "operator", key: "k-free" });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ returnId: f.returnId, status: `${outcome}_requested` });
      expect(decisions("payments:refund")).toEqual([]);
      expect(refunds).toEqual([]);
    },
  );

  it("a viewer is 403 and another tenant 404 whatever the body claims; nothing is decided or paid", async () => {
    const { h, f, refunds, resolve } = await accepted();
    expect((await resolve(REFUND, { token: "viewer" })).status).toBe(403);
    const foreign = await resolve(
      { ...REFUND, tenantId: HARNESS_TENANT },
      { token: "admin", tenant: "shop-b" },
    );
    expect(foreign.status).toBe(404);
    expect(refunds).toEqual([]);
    expect(await stored(h, f.orderId)).toMatchObject({ status: "items_accepted" });
  });
});

/** The same return with its refund decided and answered "not confirmed", over a scripted Payments port. */
async function refundDecided() {
  const payments = new ScriptedPaymentsPort();
  const h = await boot({ paymentsPort: payments });
  const f = await inspected(h);
  expect((await accept(h, f.returnId, decide(f.line, "discard"))).status).toBe(200);
  payments.answer = { state: "unconfirmed", refundId: "refund-1" };
  const resolved = await h.send("POST", `/returns/${f.returnId}/resolution`, REFUND, {
    token: "admin",
  });
  expect(resolved).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
  payments.requests.length = 0;
  payments.reads.length = 0;
  const finish = (body?: unknown, options: SendOptions = { token: "admin" }) =>
    h.send("POST", `/returns/${f.returnId}/refund/finish`, body, options);
  return { h, f, payments, finish };
}

describe("POST /returns/:returnId/refund/finish", () => {
  it("answers 202 while nobody knows, 200 once it is paid, and never from the response cache", async () => {
    const { f, payments, finish } = await refundDecided();
    const answer = { returnId: f.returnId, amountMinor: 1000, currency: "EGP" };
    expect(await finish(undefined, { token: "admin", key: "k-1" })).toEqual({
      status: 202,
      body: { ...answer, state: "unconfirmed", refundId: "refund-1" },
    });
    payments.answer = { state: "completed" };
    expect(await finish(undefined, { token: "admin", key: "k-1" })).toEqual({
      status: 200,
      body: { ...answer, state: "completed" },
    });
    expect(payments.requests).toHaveLength(2);
  });

  it.each([
    ["refused", "REFUND_REFUSED"],
    ["blocked", "REFUND_UNCONFIRMED"],
    ["not_possible", "RETURN_REFUND_NOT_POSSIBLE"],
  ] as const)("%s is 409 %s", async (state, code) => {
    const { payments, finish } = await refundDecided();
    payments.answer = { state };
    expect(await finish()).toMatchObject({ status: 409, body: { code } });
  });

  it.each(["operator", "viewer"] as const)(
    "a %s is 403 and Payments is never asked",
    async (token) => {
      const { payments, finish } = await refundDecided();
      expect((await finish(undefined, { token })).status).toBe(403);
      expect(payments.reads).toEqual([]);
      expect(payments.requests).toEqual([]);
    },
  );

  it("another tenant's return is 404", async () => {
    const { payments, finish } = await refundDecided();
    expect((await finish(undefined, { token: "admin", tenant: "shop-b" })).status).toBe(404);
    expect(payments.requests).toEqual([]);
  });

  it("an unproven failure needs staff's word, kept under the signed-in person", async () => {
    const { h, f, payments, finish } = await refundDecided();
    payments.refunds = { settlement: "refused", attempts: 1, unproven: true };
    payments.answer = { state: "completed" };
    expect(await finish({})).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_UNPROVEN" },
    });
    expect(payments.requests).toEqual([]);
    expect((await finish({ previousNotPaid: true, note: " not on the dashboard " })).status).toBe(
      200,
    );
    expect(payments.requests.map((r) => r.idempotencyKey)).toEqual([`${f.returnId}:refund:1`]);
    const kept = await wiring.returns.repository.findById(f.returnId, HARNESS_TENANT);
    expect(kept?.storedDecision["refundNotPaid"]).toEqual([
      { actorId: "staff-admin", at: clock.now().toISOString(), note: "not on the dashboard" },
    ]);
    expect(h.auditTrail.snapshot().at(-1)).toMatchObject({
      permission: "payments:refund",
      principalId: "staff-admin",
    });
  });

  it.each([
    { amountMinor: 1, currency: "USD" },
    { actorId: "someone-else" },
    { previousNotPaid: true },
    { note: "no confirmation" },
    { previousNotPaid: false, note: "x" },
    { previousNotPaid: true, note: "   " },
    { previousNotPaid: true, note: "x".repeat(501) },
  ])("refuses the body %j and sends nothing", async (body) => {
    const { payments, finish } = await refundDecided();
    expect((await finish(body)).status).toBe(422);
    expect(payments.requests).toEqual([]);
  });
});

describe("POST /returns/:returnId/transitions: closing a return with a decided refund", () => {
  const closing = (h: Harness, returnId: string) => (body: object, options: SendOptions) =>
    h.send("POST", `/returns/${returnId}/transitions`, { toStatus: "closed", ...body }, options);
  const WITHOUT = { withoutRefund: true, note: " cash given " };

  it("an operator closes it once it is paid; until then 409, and the refusal is not replayed", async () => {
    const { h, f, payments } = await refundDecided();
    const close = closing(h, f.returnId);
    const operator = { token: "operator", key: "k-close" } as const;
    expect(await close({}, operator)).toMatchObject({
      status: 409,
      body: { code: "RETURN_REFUND_NOT_COMPLETED" },
    });
    payments.refunds = { settlement: "completed", attempts: 1 };
    expect(await close({}, operator)).toEqual({
      status: 200,
      body: { returnId: f.returnId, status: "closed" },
    });
    // N12: a repeat gets the state as it is now, not a stored answer
    expect(await close({}, operator)).toMatchObject({
      status: 409,
      body: { code: "BUSINESS_RULE" },
    });
  });

  it("closing it without a refund needs payments:refund; the signed-in person and the note are kept", async () => {
    const { h, f, payments } = await refundDecided();
    payments.refunds = { settlement: "refused", attempts: 1 };
    const close = closing(h, f.returnId);
    const denied = await close(WITHOUT, { token: "operator" });
    expect(denied.status).toBe(403);
    expect(await stored(h, f.orderId)).toMatchObject({ status: "refund_requested" });
    const claimed = { ...WITHOUT, actorId: "someone-else" };
    expect((await close(claimed, { token: "admin" })).status).toBe(200);
    const kept = await wiring.returns.repository.findById(f.returnId, HARNESS_TENANT);
    expect(kept?.storedDecision["closedWithoutRefund"]).toEqual({
      actorId: "staff-admin",
      note: "cash given",
      at: clock.now().toISOString(),
    });
  });

  it.each([
    { withoutRefund: true },
    { withoutRefund: true, note: "" },
    { withoutRefund: true, note: "   " },
    { withoutRefund: true, note: "x".repeat(501) },
    { withoutRefund: "true", note: "x" },
    { withoutRefund: false, note: "x" },
    { withoutRefund: false },
    { note: "no flag" },
  ])("refuses %j before Payments is asked", async (body) => {
    const { h, f, payments } = await refundDecided();
    expect((await closing(h, f.returnId)(body, { token: "admin" })).status).toBe(422);
    expect(payments.reads).toEqual([]);
  });
});

describe("GET /orders/:orderId/returns: what became of a decided refund", () => {
  const item = async (h: Harness, orderId: string) => {
    const listed = await h.send("GET", `/orders/${orderId}/returns`, undefined, {
      token: "viewer",
    });
    expect(listed.status).toBe(200);
    return (listed.body["items"] as Record<string, unknown>[])[0] ?? {};
  };

  it.each(["completed", "unconfirmed", "refused", "not_started"] as const)(
    "%s, with the payment that holds it",
    async (settlement) => {
      const { h, f, payments } = await refundDecided();
      const paymentIntentId = settlement === "not_started" ? null : "intent-1";
      payments.refunds = { settlement, paymentIntentId };
      expect(await item(h, f.orderId)).toMatchObject({
        refundSettlement: settlement,
        refundPaymentIntentId: paymentIntentId,
      });
    },
  );

  it("both fields are absent when Payments cannot be read, never not_started", async () => {
    const { h, f, payments } = await refundDecided();
    payments.refunds = new Error("payments are down");
    const read = await item(h, f.orderId);
    expect(read).toMatchObject({ status: "refund_requested", refundOutcome: "refund" });
    expect(read).not.toHaveProperty("refundSettlement");
    expect(read).not.toHaveProperty("refundPaymentIntentId");
  });

  it("both fields are absent on a return with no refund decision", async () => {
    const { h, f } = await accepted();
    expect(await item(h, f.orderId)).not.toHaveProperty("refundSettlement");
  });
});
