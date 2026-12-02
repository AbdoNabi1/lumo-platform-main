import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type * as InventoryModule from "@platform/inventory";
import type { WiredInventory } from "@platform/inventory";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInventoryHttpHarness,
  type InventoryHttpHarness,
} from "./testing/inventory-http-harness";

/** The REAL `wireInventory`, remembered so the history and the outbox of the very stores the HTTP stack uses can be read. */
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
 * Wave 3a-2 / T3-C (plan-review-3 R12-B backend half) — the stock write routes' idempotency through the REAL stack with
 * persisted in-memory response/claim stores and real permissions. "Lost response" = the request committed, the caller
 * never saw the answer; the retry re-sends the SAME key and body. Every sequence must leave exactly ONE stock change,
 * ONE history row and ONE outbox event.
 */
let h: InventoryHttpHarness;
let seq = 0;
const nextTenant = (): string => `t-idem-${(seq += 1)}`;

beforeAll(async () => {
  h = createInventoryHttpHarness({ serializer: new InMemoryEventSerializer() });
  await h.start();
});
afterAll(async () => {
  await h.stop();
});
beforeEach(() => {
  expect.hasAssertions();
});

async function stocked(tenant: string) {
  const { productId, variantIds } = await h.createProduct(tenant, 1);
  const variantId = variantIds[0]!;
  const warehouseId = await h.registerLocation(tenant);
  const received = await h.post(
    "/inventory/receive",
    { productId, variantId, warehouseId, quantity: 10 },
    tenant,
  );
  expect(received.statusCode).toBe(200);
  // earlier events are delivered: only the sequence under test may add one
  await wiring.inventory.drainOutbox();
  return { productId, variantId, warehouseId };
}

async function onHandOf(tenant: string, productId: string): Promise<number> {
  const res = await h.get(`/products/${productId}/inventory`, tenant);
  return (res.json() as { onHand: number }[])[0]?.onHand ?? -1;
}
async function historyRows(tenant: string, productId: string): Promise<number> {
  const res = await h.get(`/inventory/adjustments?productId=${productId}&first=100`, tenant);
  return (res.json() as { items: unknown[] }).items.length;
}
/** Outbox events still waiting for the relay = the events written since the last drain. */
const outboxEvents = (): Promise<number> => wiring.inventory.drainOutbox();

const newKey = (): string => `key-${crypto.randomUUID()}`;

describe("inventory write idempotency (lost response, retries)", () => {
  it("commit, lost response, retry with the same key and body → one stock change, one history row, one outbox event, identical replay body", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, delta: -3, reason: "damaged" };
    const key = newKey();

    const first = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(first.statusCode).toBe(200);
    // the caller never sees `first`; it retries blindly
    const retry = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());

    expect(await onHandOf(tenant, productId)).toBe(7);
    expect(await historyRows(tenant, productId)).toBe(2); // the opening receive + exactly one adjust
    expect(await outboxEvents()).toBe(1);
  });

  it("retry while the first request is still in flight → 409 CONFLICT retryable true, then the same key succeeds exactly once", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, quantity: 5 };
    const key = newKey();

    h.claims.add(h.claimKey(tenant, key)); // the first attempt is still running
    const inFlight = await h.post("/inventory/receive", body, tenant, "admin-token", key);
    expect(inFlight.statusCode).toBe(409);
    expect(inFlight.json()).toMatchObject({ code: "CONFLICT", retryable: true });
    expect(await onHandOf(tenant, productId)).toBe(10);
    expect(await outboxEvents()).toBe(0);

    h.claims.delete(h.claimKey(tenant, key)); // it finished without a cached answer
    const settled = await h.post("/inventory/receive", body, tenant, "admin-token", key);
    expect(settled.statusCode).toBe(200);
    const again = await h.post("/inventory/receive", body, tenant, "admin-token", key);
    expect(again.json()).toEqual(settled.json());
    expect(await onHandOf(tenant, productId)).toBe(15);
    expect(await historyRows(tenant, productId)).toBe(2);
    expect(await outboxEvents()).toBe(1);
  });

  it("refreshed state between attempts does not change the effect", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, onHand: 4 };
    const key = newKey();
    const first = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(first.statusCode).toBe(200);
    // the page refreshes and reads the new stock, history and levels before the retry
    expect(await onHandOf(tenant, productId)).toBe(4);
    expect((await h.get("/inventory/levels", tenant)).statusCode).toBe(200);
    expect(await historyRows(tenant, productId)).toBe(2);
    const retry = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(retry.json()).toEqual(first.json());
    expect(await onHandOf(tenant, productId)).toBe(4);
    expect(await historyRows(tenant, productId)).toBe(2);
    expect(await outboxEvents()).toBe(1);
  });

  it("a refused attempt (BUSINESS_RULE) replays the same refusal for the same key and writes nothing", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    expect(
      (
        await h.post(
          "/inventory/reserve",
          { productId, variantId, warehouseId, quantity: 6, reference: "order-1" },
          tenant,
        )
      ).statusCode,
    ).toBe(201);
    await wiring.inventory.drainOutbox();
    const body = { productId, variantId, warehouseId, onHand: 2 }; // below the 6 reserved
    const key = newKey();
    const first = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    const retry = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect([first.statusCode, retry.statusCode]).toEqual([409, 409]);
    expect(first.json()).toMatchObject({ code: "BUSINESS_RULE" });
    expect(retry.json()).toEqual(first.json());
    expect(await onHandOf(tenant, productId)).toBe(10);
    expect(await historyRows(tenant, productId)).toBe(1);
    expect(await outboxEvents()).toBe(0);
  });
});

describe("R12-B — a pre-cache refusal never resolves an earlier attempt", () => {
  it("commit + lost response → expired token 401 → renewed authorization → retry of the original key/body → one stock effect", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, delta: 4 };
    const key = newKey();

    const committed = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(committed.statusCode).toBe(200); // ... and the response is lost

    const expired = await h.post("/inventory/adjust", body, tenant, "expired-token", key);
    expect(expired.statusCode).toBe(401); // refused BEFORE the cache: says nothing about the earlier commit
    expect(await onHandOf(tenant, productId)).toBe(14);

    const renewed = await h.post("/inventory/adjust", body, tenant, "admin-token", key);
    expect(renewed.statusCode).toBe(200);
    expect(renewed.json()).toEqual(committed.json());
    expect(await onHandOf(tenant, productId)).toBe(14);
    expect(await historyRows(tenant, productId)).toBe(2);
    expect(await outboxEvents()).toBe(1);
  });

  it("in-flight CONFLICT → permission refusal → retry of the same key/body → one stock effect", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, quantity: 2 };
    const key = newKey();

    h.claims.add(h.claimKey(tenant, key));
    expect((await h.post("/inventory/receive", body, tenant, "admin-token", key)).statusCode).toBe(
      409,
    );
    // the same operation re-sent by someone who may not write: refused before the cache, nothing known about the first
    const denied = await h.post("/inventory/receive", body, tenant, "viewer-token", key);
    expect(denied.statusCode).toBe(403);
    expect(await onHandOf(tenant, productId)).toBe(10);

    h.claims.delete(h.claimKey(tenant, key));
    const retried = await h.post("/inventory/receive", body, tenant, "admin-token", key);
    expect(retried.statusCode).toBe(200);
    expect(await onHandOf(tenant, productId)).toBe(12);
    expect(await historyRows(tenant, productId)).toBe(2);
    expect(await outboxEvents()).toBe(1);
  });

  it("a first never-sent role denial writes nothing and leaves the key free for the real attempt", async () => {
    const tenant = nextTenant();
    const { productId, variantId, warehouseId } = await stocked(tenant);
    const body = { productId, variantId, warehouseId, delta: 1 };
    const key = newKey();
    expect((await h.post("/inventory/adjust", body, tenant, "viewer-token", key)).statusCode).toBe(
      403,
    );
    expect(await historyRows(tenant, productId)).toBe(1);
    expect((await h.post("/inventory/adjust", body, tenant, "admin-token", key)).statusCode).toBe(
      200,
    );
    expect(await onHandOf(tenant, productId)).toBe(11);
    expect(await outboxEvents()).toBe(1);
  });
});
