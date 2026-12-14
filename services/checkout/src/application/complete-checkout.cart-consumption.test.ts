import { describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { logger } from "@platform/utils";
import { CheckoutSession } from "../domain/checkout-session";
import type { CheckoutSessionRepository } from "../domain/checkout-session-repository";
import { CheckoutAddress } from "../domain/value-objects/checkout-address";
import { CheckoutItem } from "../domain/value-objects/checkout-item";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { CompleteCheckout } from "./complete-checkout.use-case";
import type {
  CartConsumptionPort,
  CartSnapshotPort,
  InventoryValidationPort,
  OrderCancellationPort,
  OrderCreationPort,
  OrderStockReservationPort,
} from "./ports";

/**
 * SF-1 (K1, A1, A5b): the shopper's cart is consumed once the order is placed and committed
 * (awaited, best effort, never for a draft/invoice session or a refused order), and a guest
 * completion first proves the cart it was started from still holds what the checkout holds.
 */
const T = "tenant-a";

class FakeSessions implements CheckoutSessionRepository {
  readonly store = new Map<string, CheckoutSession>();
  save(session: CheckoutSession): Promise<void> {
    this.store.set(session.id.toString(), session);
    return Promise.resolve();
  }
  findById(id: string): Promise<CheckoutSession | null> {
    return Promise.resolve(this.store.get(id) ?? null);
  }
}

const address = {
  name: "Mona",
  phone: "01000000000",
  line1: "1 Main St",
  city: "Springfield",
  postalCode: "00000",
  country: "US",
};
function must<V>(r: { ok: boolean; value?: V }): V {
  if (!r.ok || r.value === undefined) throw new Error("invalid fixture");
  return r.value;
}

const ids: IdGenerator = (() => {
  let n = 0;
  return { generate: () => `evt-${(n += 1)}` };
})();
const clock: Clock = { now: () => new Date("2026-11-26T00:00:00.000Z") };

interface Options {
  readonly cartRef?: string;
  readonly draft?: boolean;
  readonly gate1?: "short";
  readonly gate2?: "short";
  readonly consume?: CartConsumptionPort["consume"];
  readonly snapshot?: CartSnapshotPort["check"];
  readonly withConsumption?: boolean;
  readonly existingOrder?: boolean;
  readonly unitOfWork?: TransactionalUnitOfWork<unknown>;
}

function setup(opts: Options = {}) {
  const sessions = new FakeSessions();
  const session = CheckoutSession.start(
    UniqueEntityId.from("00000000-0000-4000-8000-000000000001"),
    opts.cartRef ?? "00000000-0000-4000-8000-0000000000c1",
    undefined,
    "guest-ref",
    "USD",
  );
  const item = must(
    CheckoutItem.create("00000000-0000-4000-8000-0000000000a1", 2, 1000, "USD", {
      variantRef: "00000000-0000-4000-8000-0000000000b1",
      sku: "SKU-1",
      title: "Linen mug",
      variantTitle: "Blue",
    }),
  );
  session.loadItems([item]);
  if (opts.draft === true) {
    session.applyDraftTerms({
      draftOrderRef: "00000000-0000-4000-8000-0000000000d1",
      draftNumber: "D1",
      shipping: { title: "Courier", amountMinor: 0 },
    });
  }
  session.setBillingAddress(must(CheckoutAddress.create(address)));
  session.setShippingAddress(must(CheckoutAddress.create(address)));
  session.recalculateTotals("evt-t", new Date(0));
  session.pullDomainEvents();
  sessions.store.set(session.id.toString(), session);

  const consumed: unknown[] = [];
  let committedAtConsume: boolean | undefined;
  let committed = false;
  const baseUow = new InMemoryUnitOfWork();
  const unitOfWork: TransactionalUnitOfWork<unknown> = opts.unitOfWork ?? {
    run: async (work) => {
      const value = await baseUow.run(work);
      committed = true;
      return value;
    },
  };
  const consume: CartConsumptionPort["consume"] =
    opts.consume ??
    ((input) => {
      committedAtConsume = committed;
      consumed.push(input);
      return Promise.resolve();
    });
  const created: unknown[] = [];
  const orderCreation: OrderCreationPort = {
    create: (input) => {
      created.push(input);
      return Promise.resolve({ orderRef: "order-1" });
    },
  };
  const cancelled: string[] = [];
  const stockReservation: OrderStockReservationPort = {
    reserve: () =>
      Promise.resolve(
        opts.gate2 === "short"
          ? { ok: false as const, reason: "insufficient stock" }
          : { ok: true as const },
      ),
    release: () => Promise.resolve(),
  };
  const orderCancellation: OrderCancellationPort = {
    cancel: (orderId) => {
      cancelled.push(orderId);
      return Promise.resolve();
    },
  };
  const inventoryValidation: InventoryValidationPort = {
    validate: () =>
      Promise.resolve(
        opts.gate1 === "short"
          ? { valid: false, reason: "insufficient stock for product" }
          : { valid: true },
      ),
  };
  const snapshotCalls: unknown[] = [];
  const cartSnapshot: CartSnapshotPort | undefined =
    opts.snapshot === undefined
      ? undefined
      : {
          check: (input) => {
            snapshotCalls.push(input);
            return (opts.snapshot as CartSnapshotPort["check"])(input);
          },
        };
  const lookups: unknown[] = [];
  const useCase = new CompleteCheckout({
    sessions,
    unitOfWork,
    idGenerator: ids,
    clock,
    orderCreation,
    stockReservation,
    orderCancellation,
    inventoryValidation,
    ...(opts.withConsumption === false ? {} : { cartConsumption: { consume } }),
    ...(cartSnapshot === undefined ? {} : { cartSnapshot }),
    ...(opts.existingOrder === true
      ? {
          existingOrder: {
            findForCheckout: (input) => {
              lookups.push(input);
              return Promise.resolve({ orderRef: "order-0" });
            },
          },
        }
      : {}),
  });
  const complete = (extra: { readonly requireCartSnapshot?: boolean } = {}) =>
    useCase.execute({
      tenantId: T,
      checkoutSessionId: session.id.toString(),
      idempotencyKey: "idem-1",
      ...extra,
    });
  return {
    complete,
    consumed,
    created,
    cancelled,
    snapshotCalls,
    sessions,
    session,
    committedAtConsume: () => committedAtConsume,
  };
}

describe("CompleteCheckout consumes the shopper's cart (SF-1 K1)", () => {
  it("a completed checkout consumes its cart once, with the session's own refs", async () => {
    expect.hasAssertions();
    const t = setup();
    const result = await t.complete();
    expect(result.ok).toBe(true);
    expect(t.consumed).toEqual([
      {
        tenantId: T,
        cartRef: "00000000-0000-4000-8000-0000000000c1",
        checkoutSessionId: "00000000-0000-4000-8000-000000000001",
        sessionRef: "guest-ref",
      },
    ]);
  });

  it("consumes only AFTER the checkout committed (never inside the order transaction)", async () => {
    expect.hasAssertions();
    const t = setup();
    await t.complete();
    expect(t.committedAtConsume()).toBe(true);
  });

  it("the completion does not resolve before the consumption does (the storefront reads the count right after)", async () => {
    expect.hasAssertions();
    let release: () => void = () => undefined;
    let resolved = false;
    const t = setup({
      consume: () =>
        new Promise<void>((resolve) => {
          release = () => {
            resolved = true;
            resolve();
          };
        }),
    });
    let settled = false;
    const pending = t.complete().then((value) => {
      settled = true;
      return value;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    await pending;
    expect(resolved).toBe(true);
    expect(settled).toBe(true);
  });

  it("a draft/invoice session has no shopper cart: the port is never called", async () => {
    expect.hasAssertions();
    const t = setup({ draft: true });
    const result = await t.complete();
    expect(result.ok).toBe(true);
    expect(t.consumed).toEqual([]);
  });

  it("a session with a blank cart ref never calls the port", async () => {
    expect.hasAssertions();
    const t = setup({ cartRef: "" });
    const result = await t.complete();
    expect(result.ok).toBe(true);
    expect(t.consumed).toEqual([]);
  });

  it("a refusing port never fails the order; one warning with ids only, no exception text", async () => {
    expect.hasAssertions();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const t = setup({
      consume: () => Promise.reject(new Error("cart db password=hunter2 guest-ref")),
    });
    const result = await t.complete();
    expect(result.ok && result.value.state).toBe("completed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("checkout.cart_consume_failed", {
      tenantId: T,
      cartRef: "00000000-0000-4000-8000-0000000000c1",
      checkoutSessionId: "00000000-0000-4000-8000-000000000001",
    });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain("hunter2");
    expect(logged).not.toContain("guest-ref");
    warn.mockRestore();
  });

  it("a replayed completion consumes once and never throws", async () => {
    expect.hasAssertions();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const t = setup();
    await t.complete();
    const again = await t.complete();
    expect(again.ok).toBe(true);
    expect(t.consumed).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("gate 2 (the reservation lost the race): the order is undone and the cart is NOT consumed", async () => {
    expect.hasAssertions();
    const t = setup({ gate2: "short" });
    const result = await t.complete();
    expect(result.ok).toBe(false);
    expect(t.cancelled).toEqual(["order-1"]);
    expect(t.consumed).toEqual([]);
  });

  it("gate 1 (stock validation) refuses before any order: the cart is NOT consumed", async () => {
    expect.hasAssertions();
    const t = setup({ gate1: "short" });
    const result = await t.complete();
    expect(result.ok).toBe(false);
    expect(t.created).toEqual([]);
    expect(t.consumed).toEqual([]);
  });

  it("with no port wired nothing breaks", async () => {
    expect.hasAssertions();
    const t = setup({ withConsumption: false });
    expect((await t.complete()).ok).toBe(true);
  });

  it("the reused-existing-order path still consumes (heals a consume the first attempt never reached)", async () => {
    expect.hasAssertions();
    const t = setup({ existingOrder: true });
    const result = await t.complete();
    expect(result.ok && result.value.orderRef).toBe("order-0");
    expect(t.created).toEqual([]);
    expect(t.consumed).toHaveLength(1);
  });
});

describe("CompleteCheckout guards the bound cart snapshot (SF-1 A1/A5b)", () => {
  const SNAPSHOT_CALL = {
    tenantId: T,
    sessionRef: "guest-ref",
    cartRef: "00000000-0000-4000-8000-0000000000c1",
  };

  it("a matching snapshot proceeds; the port gets the session's own items", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("match") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(result.ok).toBe(true);
    expect(t.snapshotCalls).toHaveLength(1);
    const call = t.snapshotCalls[0] as { items: readonly CheckoutItem[] } & typeof SNAPSHOT_CALL;
    expect(call).toMatchObject(SNAPSHOT_CALL);
    expect(call.items.map((item) => [item.productRef, item.variantRef, item.quantity])).toEqual([
      ["00000000-0000-4000-8000-0000000000a1", "00000000-0000-4000-8000-0000000000b1", 2],
    ]);
    expect(t.created).toHaveLength(1);
  });

  it("a missing or foreign cart is the uniform not-found; no order is placed", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("missing") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(!result.ok && result.error.code).toBe("NOT_FOUND");
    expect(!result.ok && result.error.message).toBe("Checkout session not found");
    expect(t.created).toEqual([]);
    expect(t.consumed).toEqual([]);
  });

  it("an inactive (already ordered) cart is CART_NOT_ACTIVE; no second order", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("inactive") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(!result.ok && result.error.code).toBe("BUSINESS_RULE");
    expect(!result.ok && result.error.message).toBe("CART_NOT_ACTIVE: Cart is not active");
    expect(t.created).toEqual([]);
  });

  it("a cart that no longer matches the checkout's lines is CART_CHANGED; no order", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("changed") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(!result.ok && result.error.code).toBe("BUSINESS_RULE");
    expect(!result.ok && result.error.message).toBe("CART_CHANGED: Cart changed");
    expect(t.created).toEqual([]);
    expect(t.consumed).toEqual([]);
  });

  it("an infrastructure failure of the check fails closed: it rejects and no order is placed", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.reject(new Error("cart store down")) });
    await expect(t.complete({ requireCartSnapshot: true })).rejects.toThrow("cart store down");
    expect(t.created).toEqual([]);
  });

  it("the guard runs only when the caller asks for it (staff and internal callers do not)", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("changed") });
    const result = await t.complete();
    expect(result.ok).toBe(true);
    expect(t.snapshotCalls).toEqual([]);
  });

  it("a draft/invoice session is never held to a cart", async () => {
    expect.hasAssertions();
    const t = setup({ draft: true, snapshot: () => Promise.resolve("changed") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(result.ok).toBe(true);
    expect(t.snapshotCalls).toEqual([]);
  });

  it("an existing order of the session is recovered without asking the cart (not a second guard)", async () => {
    expect.hasAssertions();
    const t = setup({ existingOrder: true, snapshot: () => Promise.resolve("inactive") });
    const result = await t.complete({ requireCartSnapshot: true });
    expect(result.ok && result.value.orderRef).toBe("order-0");
    expect(t.snapshotCalls).toEqual([]);
  });

  it("a replay returns the recorded order and never asks the cart again", async () => {
    expect.hasAssertions();
    const t = setup({ snapshot: () => Promise.resolve("match") });
    await t.complete({ requireCartSnapshot: true });
    const again = await t.complete({ requireCartSnapshot: true });
    expect(again.ok && again.value.orderRef).toBe("order-1");
    expect(t.snapshotCalls).toHaveLength(1);
  });

  it("requiring the snapshot with no port wired fails closed", async () => {
    expect.hasAssertions();
    const t = setup();
    await expect(t.complete({ requireCartSnapshot: true })).rejects.toThrow(/cart snapshot/i);
    expect(t.created).toEqual([]);
  });
});
