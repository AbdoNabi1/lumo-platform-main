import { describe, expect, it, vi } from "vitest";
import { acceptAll, walkToInspectionCompleted } from "../testing/accepted-return-fixture";
import { ScriptedPaymentsPort } from "../testing/scripted-payments-port";
import type { Clock, IdGenerator } from "@platform/contracts";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { NotFoundError } from "@platform/utils";
import { ReturnRequest } from "../domain/return-request";
import { RefundDecision } from "../domain/value-objects/refund-decision";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { InMemoryReturnOrders } from "../infrastructure/in-memory-return-orders";
import { InMemoryReturnRequestRepository } from "../infrastructure/in-memory-return-request-repository";
import { InMemoryTenantScopedUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { ReturnsEventTranslator } from "../infrastructure/returns-event-translator";
import { GetReturnByOrder } from "./get-return-by-order.use-case";
import { ListReturnsByOrder } from "./list-returns-by-order.use-case";
import { NO_RETURN_REFUNDS } from "./ports";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";
const LINE = "00000000-0000-4000-8000-0000000000a1";
const PRODUCT = "00000000-0000-4000-8000-0000000000b1";
const T0 = new Date("2026-12-10T10:00:00.000Z");
const clock: Clock = { now: () => T0 };
const rid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function build() {
  const ids: IdGenerator = { generate: () => rid(900) };
  const repo = new InMemoryReturnRequestRepository({
    outbox: new OutboxWriter({
      store: new InMemoryOutboxStore(),
      translator: new ReturnsEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "returns",
    }),
    context: rootEventContext(ids),
    now: () => T0,
  });
  const orders = new InMemoryReturnOrders();
  orders.seed(TENANT, ORDER, [
    { orderItemRef: LINE, productRef: PRODUCT, variantRef: null, quantity: 3 },
  ]);
  const unitOfWork = new InMemoryTenantScopedUnitOfWork();
  return {
    repo,
    orders,
    list: new ListReturnsByOrder({ returns: repo, unitOfWork, orders }),
    get: new GetReturnByOrder({ returnRequests: repo, unitOfWork, orders }),
  };
}

function aReturn(
  id: number,
  options: { orderRef?: string; createdAt?: Date; productRef?: string; quantity?: number } = {},
) {
  const product = ProductRef.create(options.productRef ?? PRODUCT);
  const reason = ReturnReason.create("defective");
  if (!product.ok || !reason.ok) throw new Error("test setup");
  return ReturnRequest.create(
    UniqueEntityId.from(rid(id)),
    options.orderRef ?? ORDER,
    [
      ReturnItem.create(
        UniqueEntityId.from(LINE),
        LINE,
        product.value,
        options.quantity ?? 1,
        reason.value,
      ),
    ],
    { createdAt: options.createdAt },
  );
}

describe("ListReturnsByOrder", () => {
  it("reads a preview under the order lock only for inspected returns, and fails closed on preview errors", async () => {
    expect.hasAssertions();
    const { repo, orders } = build();
    const inspected = aReturn(1);
    walkToInspectionCompleted(inspected, { generate: () => rid(901) }, clock);
    await repo.save(inspected, TENANT);
    await repo.save(aReturn(2), TENANT);
    const preview = vi.fn(async () => ({
      lines: [
        {
          orderItemRef: LINE,
          requestedQuantity: 1,
          candidates: [],
          poolState: "absent" as const,
          shipmentPending: false,
          manualReturnRestock: { state: "unavailable" as const },
        },
      ],
    }));
    const lock = vi.spyOn(orders, "lockAndReadInTx");
    const list = new ListReturnsByOrder({
      returns: repo,
      orders,
      unitOfWork: new InMemoryTenantScopedUnitOfWork(),
      stock: { preview, apply: vi.fn() },
    });
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER, actorId: "staff" });
    expect(result.ok && result.value.acceptPreviews[rid(1)]).toEqual(
      await preview.mock.results[0]?.value,
    );
    expect(result.ok && result.value.acceptPreviews[rid(2)]).toBeUndefined();
    expect(lock).toHaveBeenCalledOnce();
    expect(preview).toHaveBeenCalledOnce();
    preview.mockRejectedValueOnce(new Error("unavailable"));
    const fallback = await list.execute({ tenantId: TENANT, orderRef: ORDER, actorId: "staff" });
    expect(fallback.ok && fallback.value.acceptPreviews[rid(1)]).toEqual({ unavailable: true });
    preview.mockResolvedValueOnce({ lines: [] });
    const malformed = await list.execute({ tenantId: TENANT, orderRef: ORDER, actorId: "staff" });
    expect(malformed.ok && malformed.value.acceptPreviews[rid(1)]).toEqual({ unavailable: true });
  });
  describe("accept preview validation", () => {
    const ITEM_1 = "0000000a-0000-4000-8000-0000000000c1";
    const ITEM_2 = "0000000b-0000-4000-8000-0000000000c2";
    const WAREHOUSE = "0000000a-0000-4000-8000-0000000000d1";
    const candidate = (overrides: Record<string, unknown> = {}) => ({
      itemId: ITEM_1,
      warehouseId: WAREHOUSE,
      warehouseName: "Main",
      remaining: 2,
      ...overrides,
    });
    const previewLine = (overrides: Record<string, unknown> = {}) => ({
      orderItemRef: LINE,
      requestedQuantity: 1,
      candidates: [candidate()],
      poolState: "eligible",
      shipmentPending: false,
      manualReturnRestock: { state: "unavailable" },
      ...overrides,
    });
    async function listWith(line: Record<string, unknown>) {
      const { repo, orders } = build();
      const inspected = aReturn(1);
      walkToInspectionCompleted(inspected, { generate: () => rid(901) }, clock);
      await repo.save(inspected, TENANT);
      const preview = vi.fn(async () => ({ lines: [line] }) as never);
      const list = new ListReturnsByOrder({
        returns: repo,
        orders,
        unitOfWork: new InMemoryTenantScopedUnitOfWork(),
        stock: { preview, apply: vi.fn() },
      });
      const result = await list.execute({ tenantId: TENANT, orderRef: ORDER, actorId: "staff" });
      return result.ok ? result.value.acceptPreviews[rid(1)] : undefined;
    }

    it.each([
      ["eligible with candidates", previewLine()],
      [
        "eligible with split locations and a null warehouse name",
        previewLine({
          candidates: [
            candidate({ warehouseName: null }),
            candidate({ itemId: ITEM_2, remaining: 1 }),
          ],
        }),
      ],
      ["exhausted with no candidates", previewLine({ poolState: "exhausted", candidates: [] })],
      ["absent with no candidates", previewLine({ poolState: "absent", candidates: [] })],
      [
        "pending that agrees with its flag",
        previewLine({ poolState: "pending", candidates: [], shipmentPending: true }),
      ],
      [
        "a known zero manual advisory",
        previewLine({
          manualReturnRestock: {
            state: "known",
            quantity: 0,
            scope: "variant_since_first_shipment",
          },
        }),
      ],
      [
        "a known positive manual advisory",
        previewLine({
          manualReturnRestock: {
            state: "known",
            quantity: 3,
            scope: "variant_since_first_shipment",
          },
        }),
      ],
    ])("publishes %s", async (_name, line) => {
      expect.hasAssertions();
      expect(await listWith(line)).toEqual({ lines: [line] });
    });

    it.each([
      ["an empty eligible set", previewLine({ candidates: [] })],
      ["a non-object candidate", previewLine({ candidates: ["x"] })],
      [
        "a candidate with a non-uuid item",
        previewLine({ candidates: [candidate({ itemId: "item" })] }),
      ],
      [
        "a candidate without a warehouse",
        previewLine({ candidates: [candidate({ warehouseId: undefined })] }),
      ],
      [
        "a candidate with a numeric warehouse name",
        previewLine({ candidates: [candidate({ warehouseName: 5 })] }),
      ],
      ["a zero remaining", previewLine({ candidates: [candidate({ remaining: 0 })] })],
      ["a fractional remaining", previewLine({ candidates: [candidate({ remaining: 1.5 })] })],
      [
        "an unsafe remaining",
        previewLine({ candidates: [candidate({ remaining: Number.MAX_SAFE_INTEGER + 1 })] }),
      ],
      [
        "duplicate candidate items",
        previewLine({ candidates: [candidate(), candidate({ remaining: 1 })] }),
      ],
      [
        "pending state without the pending flag",
        previewLine({ poolState: "pending", candidates: [] }),
      ],
      ["the pending flag without the pending state", previewLine({ shipmentPending: true })],
      [
        "a known advisory without a quantity",
        previewLine({ manualReturnRestock: { state: "known" } }),
      ],
      [
        "a known advisory without a scope",
        previewLine({ manualReturnRestock: { state: "known", quantity: 1 } }),
      ],
      [
        "a known advisory with a negative quantity",
        previewLine({
          manualReturnRestock: {
            state: "known",
            quantity: -1,
            scope: "variant_since_first_shipment",
          },
        }),
      ],
      [
        "a known advisory with a fractional quantity",
        previewLine({
          manualReturnRestock: {
            state: "known",
            quantity: 0.5,
            scope: "variant_since_first_shipment",
          },
        }),
      ],
      [
        "a known advisory with another scope",
        previewLine({ manualReturnRestock: { state: "known", quantity: 1, scope: "order" } }),
      ],
      ["an unknown advisory state", previewLine({ manualReturnRestock: { state: "maybe" } })],
    ])("falls back to unavailable for %s", async (_name, line) => {
      expect.hasAssertions();
      expect(await listWith(line)).toEqual({ unavailable: true });
    });
  });
  it("answers 404 for an unknown order, a non-UUID ref and another tenant's order", async () => {
    expect.hasAssertions();
    const { list } = build();
    for (const [tenantId, orderRef] of [
      [TENANT, "00000000-0000-4000-8000-0000000000ee"],
      [TENANT, "order-1"],
      ["tenant-b", ORDER],
    ] as const) {
      const result = await list.execute({ tenantId, orderRef });
      expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
    }
  });

  it("an existing order with no returns is ok with [] and the full quantity returnable", async () => {
    expect.hasAssertions();
    const { list } = build();
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER.toUpperCase() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({
      orderRef: ORDER,
      returns: [],
      unreadable: [],
      blocked: null,
      createRefusal: null,
    });
    expect(result.value.returnable).toEqual([
      {
        orderItemRef: LINE,
        productRef: PRODUCT,
        variantRef: null,
        ordered: 3,
        committed: 0,
        available: 3,
        blocked: false,
      },
    ]);
  });

  it("lists ascending (createdAt, id), including tied timestamps ordered by id", async () => {
    expect.hasAssertions();
    const { list, repo } = build();
    await repo.save(aReturn(5, { createdAt: T0 }), TENANT);
    await repo.save(aReturn(3, { createdAt: T0 }), TENANT);
    await repo.save(
      aReturn(9, { createdAt: new Date(T0.getTime() - 60_000), quantity: 1 }),
      TENANT,
    );
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok && result.value.returns.map((r) => r.id.toString())).toEqual([
      rid(9),
      rid(3),
      rid(5),
    ]);
    expect(result.ok && result.value.returnable[0]).toMatchObject({ committed: 3, available: 0 });
  });

  it("includes a return stored under a historical case/whitespace spelling of the order id", async () => {
    expect.hasAssertions();
    const { list, repo } = build();
    await repo.save(aReturn(1, { orderRef: ` ${ORDER.toUpperCase()}` }), TENANT);
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok && result.value.returns).toHaveLength(1);
    expect(result.ok && result.value.returnable[0]?.committed).toBe(1);
  });

  it("never lists another tenant's returns for the same order id", async () => {
    expect.hasAssertions();
    const { list, repo, orders } = build();
    orders.seed("tenant-b", ORDER, [
      { orderItemRef: LINE, productRef: PRODUCT, variantRef: null, quantity: 3 },
    ]);
    await repo.save(aReturn(1), "tenant-b");
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok && result.value.returns).toEqual([]);
  });

  it("a blocked order is still readable: 200 with `blocked` naming the reasons, and cancelled-without-shipment sets createRefusal", async () => {
    expect.hasAssertions();
    const { list, repo, orders } = build();
    await repo.save(aReturn(1, { productRef: "00000000-0000-4000-8000-0000000000b9" }), TENANT);
    orders.seed(
      TENANT,
      ORDER,
      [{ orderItemRef: LINE, productRef: PRODUCT, variantRef: null, quantity: 3 }],
      { cancelled: true },
    );
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.blocked?.code).toBe("RETURN_REVIEW_REQUIRED");
    expect(JSON.stringify(result.value.blocked?.reasons)).toContain("PRODUCT_MISMATCH");
    expect(result.value.returnable[0]).toMatchObject({ blocked: true, available: 0 });
    expect(result.value.returns).toHaveLength(1);
    expect(result.value.createRefusal).toBe("RETURN_ORDER_NOT_SHIPPED");
  });

  it("a row that cannot be read is NAMED in `unreadable` and blocks the order instead of failing the read", async () => {
    expect.hasAssertions();
    const { list, repo } = build();
    await repo.save(aReturn(1), TENANT);
    repo.seedRawRow(TENANT, {
      id: rid(2),
      orderRef: ORDER,
      items: [{ orderItemRef: LINE, productRef: "", quantity: 1, reason: { code: "x" } }],
      status: "requested",
      approval: {},
      rmaNumber: null,
      inspections: [],
      refundDecision: {},
      version: 1,
      createdAt: new Date(T0.getTime() + 5),
      submissionKey: null,
      submissionDigest: null,
      decision: {},
      receiptEvidence: {},
    });
    const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.unreadable).toEqual([{ returnId: rid(2), orderRef: ORDER }]);
    expect(result.value.returns).toHaveLength(1);
    expect(result.value.blocked?.code).toBe("RETURN_REVIEW_REQUIRED");
  });
});

describe("GetReturnByOrder", () => {
  it("returns the NEWEST return deterministically, with id as the tie-break", async () => {
    expect.hasAssertions();
    const { get, repo } = build();
    await repo.save(aReturn(2, { createdAt: new Date(T0.getTime() - 1000) }), TENANT);
    await repo.save(aReturn(4, { createdAt: T0 }), TENANT);
    await repo.save(aReturn(7, { createdAt: T0 }), TENANT);
    const result = await get.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(result.ok && result.value.id.toString()).toBe(rid(7));
  });

  it("finds a return stored under a historical spelling of the order id", async () => {
    expect.hasAssertions();
    const { get, repo } = build();
    await repo.save(aReturn(1, { orderRef: ORDER.toUpperCase() }), TENANT);
    const result = await get.execute({ tenantId: TENANT, orderRef: ` ${ORDER} ` });
    expect(result.ok && result.value.id.toString()).toBe(rid(1));
  });

  it("answers 404 for an unknown order, for an order with no return, and across tenants", async () => {
    expect.hasAssertions();
    const { get, repo } = build();
    const noReturn = await get.execute({ tenantId: TENANT, orderRef: ORDER });
    expect(!noReturn.ok && noReturn.error).toBeInstanceOf(NotFoundError);
    const unknown = await get.execute({
      tenantId: TENANT,
      orderRef: "00000000-0000-4000-8000-0000000000ee",
    });
    expect(!unknown.ok && unknown.error).toBeInstanceOf(NotFoundError);
    await repo.save(aReturn(1), TENANT);
    const foreign = await get.execute({ tenantId: "tenant-b", orderRef: ORDER });
    expect(!foreign.ok && foreign.error).toBeInstanceOf(NotFoundError);
  });
});

describe("ListReturnsByOrder - what became of each decided refund", () => {
  /** An order with a refund return (1), a replacement (2), an undecided one (3) and a second refund return (4). */
  async function listed() {
    const { repo, orders } = build();
    let n = 910;
    const ids = { generate: () => rid((n += 1)) };
    for (const [id, outcome] of [
      [1, "refund"],
      [2, "replacement"],
      [3, undefined],
      [4, "refund"],
    ] as const) {
      const rr = aReturn(id, { createdAt: new Date(T0.getTime() + id) });
      walkToInspectionCompleted(rr, ids, clock);
      if (outcome !== undefined) {
        acceptAll(rr, [{ orderItemRef: LINE, disposition: "discard" }], ids, clock);
        const decision = RefundDecision.create(outcome, 400, "EGP");
        if (!decision.ok) throw new Error("test setup");
        rr.decideResolution(decision.value, ids.generate(), clock.now());
      }
      await repo.save(rr, TENANT);
    }
    let open = 0;
    const payments = new ScriptedPaymentsPort();
    const list = new ListReturnsByOrder({
      returns: repo,
      orders,
      paymentsPort: payments,
      unitOfWork: {
        run: async (_tenantId, work) => {
          open += 1;
          try {
            return await work(undefined);
          } finally {
            open -= 1;
          }
        },
      },
    });
    const read = async () => {
      const result = await list.execute({ tenantId: TENANT, orderRef: ORDER });
      if (!result.ok) throw result.error;
      return result.value;
    };
    return { payments, read, openTransactions: () => open };
  }

  it("reads the refund returns once, together, with no transaction open, and never crosses them", async () => {
    expect.hasAssertions();
    const { payments, read, openTransactions } = await listed();
    let openAtRead = -1;
    payments.readRefunds = (orderRef, returnIds, tenantId) => {
      openAtRead = openTransactions();
      payments.reads.push({ orderRef, returnIds, tenantId });
      return Promise.resolve(
        new Map([
          [rid(4), { ...NO_RETURN_REFUNDS, settlement: "completed", paymentIntentId: "intent-2" }],
          [
            rid(1),
            { ...NO_RETURN_REFUNDS, settlement: "unconfirmed", paymentIntentId: "intent-1" },
          ],
        ]),
      );
    };
    expect((await read()).refunds).toEqual({
      [rid(1)]: { settlement: "unconfirmed", paymentIntentId: "intent-1" },
      [rid(4)]: { settlement: "completed", paymentIntentId: "intent-2" },
    });
    expect(payments.reads).toEqual([
      { orderRef: ORDER, returnIds: [rid(1), rid(4)], tenantId: TENANT },
    ]);
    expect(openAtRead).toBe(0);
  });

  it("says nothing when Payments cannot be read; the list itself is still answered", async () => {
    expect.hasAssertions();
    const { payments, read } = await listed();
    payments.refunds = new Error("payments are down");
    const result = await read();
    expect(result.refunds).toEqual({});
    expect(result.returns).toHaveLength(4);
  });
});
