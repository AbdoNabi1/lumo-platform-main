import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { UniqueEntityId } from "@platform/domain";
import { BusinessRuleError, ConcurrencyError } from "@platform/utils";
import { CheckoutSession } from "../domain/checkout-session";
import type { CheckoutSessionRepository } from "../domain/checkout-session-repository";
import { CheckoutAddress } from "../domain/value-objects/checkout-address";
import { CheckoutItem } from "../domain/value-objects/checkout-item";
import {
  CheckoutSessionMapper,
  type CheckoutSessionRow,
} from "../infrastructure/checkout-session.mapper";
import type {
  ExistingOrderLookupPort,
  InventoryValidationPort,
  OrderCancellationPort,
  OrderCreationPort,
  OrderPlacedPort,
  OrderStockReservationPort,
  StockReservationResult,
} from "./ports";
import { CompleteCheckout } from "./complete-checkout.use-case";

/**
 * PR #29 review-2 finding 1: one checkout session must never end up with two orders. The scenario is
 * Sol's probe, run against the REAL `CompleteCheckout` with fakes that keep the semantics that matter:
 * the order port commits independently of the session's unit of work, the session repository is
 * optimistic (a stale version is refused), and the transport releases the idempotency claim when an
 * execution throws, so the SAME key can execute again against the still-open session.
 */

const TENANT = "tenant-a";
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const CUSTOMER = "customer-1";

function must<T>(r: { ok: boolean; value?: T }): T {
  if (!r.ok || r.value === undefined) throw new Error("invalid fixture");
  return r.value;
}

function address(line1 = "1 Main St"): CheckoutAddress {
  return must(
    CheckoutAddress.create({ line1, city: "Springfield", postalCode: "00000", country: "US" }),
  );
}

function readySession(): CheckoutSession {
  const session = CheckoutSession.start(
    UniqueEntityId.from(SESSION_ID),
    "cart-1",
    CUSTOMER,
    "session-1",
    "USD",
  );
  session.loadItems([must(CheckoutItem.create("product-1", 2, 1000, "USD"))]);
  session.setBillingAddress(address());
  session.setShippingAddress(address());
  session.recalculateTotals("evt-totals", new Date(0));
  session.pullDomainEvents();
  return session;
}

/** A session repository with the production repository's optimistic lock (`WHERE id AND version`). */
class OptimisticSessionRepository implements CheckoutSessionRepository {
  private readonly rows = new Map<
    string,
    { row: ReturnType<typeof CheckoutSessionMapper.toRow>; version: number }
  >();

  async save(session: CheckoutSession, tenantId: string): Promise<void> {
    const id = session.id.toString();
    const stored = this.rows.get(id);
    if (stored === undefined) {
      this.rows.set(id, { row: CheckoutSessionMapper.toRow(session, tenantId), version: 1 });
      return;
    }
    if (session.version !== stored.version) {
      throw new ConcurrencyError(
        `CheckoutSession ${id} was modified concurrently (expected version ${session.version})`,
      );
    }
    stored.row = CheckoutSessionMapper.toRow(session, tenantId);
    stored.version += 1;
  }

  async findById(id: string): Promise<CheckoutSession | null> {
    const stored = this.rows.get(id);
    if (stored === undefined) return null;
    return CheckoutSessionMapper.toDomain({
      ...stored.row,
      version: stored.version,
    } as unknown as CheckoutSessionRow);
  }

  versionOf(id: string): number | undefined {
    return this.rows.get(id)?.version;
  }
}

class NoopUnitOfWork {
  async run<T>(work: (context: unknown) => Promise<T>): Promise<T> {
    return work(undefined);
  }
}

interface CommittedOrder {
  readonly orderRef: string;
  readonly tenantId: string;
  readonly checkoutSessionId: string;
  cancelled: boolean;
}

/** Orders as the other context holds them: committed by `create`, independently of the session's save. */
class CommittedOrders implements OrderCreationPort, ExistingOrderLookupPort {
  readonly orders: CommittedOrder[] = [];
  readonly lookups: { tenantId: string; checkoutSessionId: string }[] = [];
  createCalls = 0;
  /** Runs once, right after the order committed and before `create` returns (the interleaving). */
  afterCommit: (() => Promise<void>) | undefined;
  lookupError: Error | undefined;

  async create(
    input: Parameters<OrderCreationPort["create"]>[0],
  ): Promise<{ readonly orderRef: string; readonly customerRef?: string }> {
    this.createCalls += 1;
    const orderRef = `order-${this.orders.length + 1}`;
    this.orders.push({
      orderRef,
      tenantId: input.tenantId,
      checkoutSessionId: input.checkoutSessionId,
      cancelled: false,
    });
    const hook = this.afterCommit;
    this.afterCommit = undefined;
    if (hook !== undefined) await hook();
    return { orderRef, customerRef: CUSTOMER };
  }

  async findForCheckout(input: {
    readonly tenantId: string;
    readonly checkoutSessionId: string;
  }): Promise<{ readonly orderRef: string; readonly customerRef?: string } | null> {
    this.lookups.push({ ...input });
    if (this.lookupError !== undefined) throw this.lookupError;
    const found = this.orders.find(
      (order) =>
        !order.cancelled &&
        order.tenantId === input.tenantId &&
        order.checkoutSessionId === input.checkoutSessionId,
    );
    return found === undefined ? null : { orderRef: found.orderRef, customerRef: CUSTOMER };
  }

  cancel(orderRef: string): void {
    const order = this.orders.find((candidate) => candidate.orderRef === orderRef);
    if (order !== undefined) order.cancelled = true;
  }
}

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => `evt-${(counter += 1)}` };
}

const clock: Clock = { now: () => new Date("2026-06-30T00:00:00.000Z") };
const input = { tenantId: TENANT, checkoutSessionId: SESSION_ID, idempotencyKey: "key-1" };

async function build(options: {
  readonly lookup?: boolean;
  readonly inventory?: InventoryValidationPort;
  readonly reservation?: OrderStockReservationPort;
  readonly cancellation?: OrderCancellationPort;
  readonly orderPlaced?: OrderPlacedPort;
}) {
  const sessions = new OptimisticSessionRepository();
  await sessions.save(readySession(), TENANT);
  const orders = new CommittedOrders();
  const useCase = new CompleteCheckout({
    sessions,
    unitOfWork: new NoopUnitOfWork(),
    idGenerator: sequentialIds(),
    clock,
    orderCreation: orders,
    ...(options.lookup === false ? {} : { existingOrder: orders }),
    ...(options.inventory === undefined ? {} : { inventoryValidation: options.inventory }),
    ...(options.reservation === undefined ? {} : { stockReservation: options.reservation }),
    ...(options.cancellation === undefined ? {} : { orderCancellation: options.cancellation }),
    ...(options.orderPlaced === undefined ? {} : { orderPlaced: options.orderPlaced }),
  });
  return { sessions, orders, useCase };
}

/** The preparation write a reloaded page used to replay: a billing write that bumps the version. */
function preparationWriteAfterCommit(sessions: OptimisticSessionRepository) {
  return async () => {
    const session = await sessions.findById(SESSION_ID);
    if (session === null) throw new Error("fixture: session missing");
    session.setBillingAddress(address("2 Other St"));
    await sessions.save(session, TENANT);
  };
}

describe("CompleteCheckout — one checkout session never creates two orders (review-2 finding 1)", () => {
  it("deferred completion + version conflict: the order commits, a write bumps the session, the save fails; the SAME key runs again and reuses the order (exactly ONE order)", async () => {
    const { sessions, orders, useCase } = await build({});
    orders.afterCommit = preparationWriteAfterCommit(sessions);

    // Execution 1: the order commits independently, then its optimistic save loses to the write.
    await expect(useCase.execute(input)).rejects.toBeInstanceOf(ConcurrencyError);
    expect(orders.orders).toHaveLength(1);
    expect((await sessions.findById(SESSION_ID))?.orderRef).toBeNull();

    // The transport released the claim: the same key executes again against the still-open session.
    const second = await useCase.execute(input);

    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error("expected ok");
    expect(second.value.orderRef).toBe("order-1");
    expect(orders.createCalls).toBe(1);
    expect(orders.orders).toHaveLength(1); // across BOTH executions
    const stored = await sessions.findById(SESSION_ID);
    expect(stored?.orderRef).toBe("order-1");
    expect(stored?.state.value).toBe("completed");
  });

  it("the same interleaving without the lookup creates TWO orders - what Sol's probe showed (the test is sensitive to the guard)", async () => {
    const { sessions, orders, useCase } = await build({ lookup: false });
    orders.afterCommit = preparationWriteAfterCommit(sessions);

    await expect(useCase.execute(input)).rejects.toBeInstanceOf(ConcurrencyError);
    const second = await useCase.execute(input);

    expect(second.ok).toBe(true);
    expect(orders.orders).toHaveLength(2);
  });

  it("a second CompleteCheckout for a session whose order already exists reuses it: no order is created, no stock re-validation, the stock is held for that order", async () => {
    const validated: string[] = [];
    const reserved: string[] = [];
    const inventory: InventoryValidationPort = {
      validate: async () => {
        validated.push("validate");
        return { valid: true };
      },
    };
    const reservation: OrderStockReservationPort = {
      reserve: async (orderId): Promise<StockReservationResult> => {
        reserved.push(orderId);
        return { ok: true };
      },
      release: async () => undefined,
    };
    const announced: { orderRef: string; customerRef: string | undefined }[] = [];
    const { sessions, orders, useCase } = await build({
      inventory,
      reservation,
      orderPlaced: {
        orderPlaced: async ({ orderRef, customerRef }) => {
          announced.push({ orderRef, customerRef });
        },
      },
    });
    orders.orders.push({
      orderRef: "order-existing",
      tenantId: TENANT,
      checkoutSessionId: SESSION_ID,
      cancelled: false,
    });

    const result = await useCase.execute(input);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.orderRef).toBe("order-existing");
    expect(orders.createCalls).toBe(0);
    expect(validated).toEqual([]); // the existing order already holds its stock
    expect(reserved).toEqual(["order-existing"]); // reserving again is idempotent per order
    expect((await sessions.findById(SESSION_ID))?.orderRef).toBe("order-existing");
    await Promise.resolve();
    expect(announced).toEqual([{ orderRef: "order-existing", customerRef: CUSTOMER }]);
  });

  it("looks the order up in the request's tenant only: another tenant's order for the same session id is never reused", async () => {
    const { orders, useCase } = await build({});
    orders.orders.push({
      orderRef: "order-other-tenant",
      tenantId: "tenant-b",
      checkoutSessionId: SESSION_ID,
      cancelled: false,
    });

    const result = await useCase.execute(input);

    expect(orders.lookups).toEqual([{ tenantId: TENANT, checkoutSessionId: SESSION_ID }]);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.orderRef).toBe("order-2");
    expect(orders.createCalls).toBe(1);
  });

  it("a CANCELLED order (the stock-shortage undo) is not reused: the shopper completing again gets a new order", async () => {
    const { orders, useCase } = await build({});
    orders.orders.push({
      orderRef: "order-cancelled",
      tenantId: TENANT,
      checkoutSessionId: SESSION_ID,
      cancelled: true,
    });

    const result = await useCase.execute(input);

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected ok");
    expect(result.value.orderRef).toBe("order-2");
    expect(orders.createCalls).toBe(1);
  });

  it("fails closed when the lookup fails: no order is created blindly", async () => {
    const { sessions, orders, useCase } = await build({});
    orders.lookupError = new Error("orders unavailable");

    await expect(useCase.execute(input)).rejects.toThrow("orders unavailable");

    expect(orders.createCalls).toBe(0);
    expect((await sessions.findById(SESSION_ID))?.orderRef).toBeNull();
  });

  it("an existing order whose stock can no longer be held is undone like a fresh one: refused, cancelled, session left open", async () => {
    const released: string[] = [];
    let cancelledByCheckout: string | undefined;
    const reservation: OrderStockReservationPort = {
      reserve: async () => ({ ok: false, reason: "insufficient stock" }),
      release: async (orderId) => {
        released.push(orderId);
      },
    };
    const { sessions, orders, useCase } = await build({
      reservation,
      cancellation: {
        cancel: async (orderId) => {
          cancelledByCheckout = orderId;
          orders.cancel(orderId);
        },
      },
    });
    orders.orders.push({
      orderRef: "order-existing",
      tenantId: TENANT,
      checkoutSessionId: SESSION_ID,
      cancelled: false,
    });

    const result = await useCase.execute(input);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected refusal");
    expect(result.error).toBeInstanceOf(BusinessRuleError);
    expect(result.error.message).toContain("OUT_OF_STOCK");
    expect(released).toEqual(["order-existing"]);
    expect(cancelledByCheckout).toBe("order-existing");
    const stored = await sessions.findById(SESSION_ID);
    expect(stored?.orderRef).toBeNull();
    expect(stored?.state.isOpen).toBe(true);
  });
});
