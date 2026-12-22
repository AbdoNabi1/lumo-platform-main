import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError, NotFoundError, UnexpectedError, ValidationError } from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import { InMemoryReturnOrders } from "../infrastructure/in-memory-return-orders";
import { InMemoryReturnRequestRepository } from "../infrastructure/in-memory-return-request-repository";
import { InMemoryTenantScopedUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { ReturnsEventTranslator } from "../infrastructure/returns-event-translator";
import {
  CreateReturnRequest,
  type CreateReturnRequestInput,
  computeSubmissionDigest,
} from "./create-return-request.use-case";
import type { ReturnOrderFacts, ReturnOrdersPort, TenantScopedUnitOfWork } from "./ports";

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-000000000001";
const LINE_1 = "00000000-0000-4000-8000-0000000000a1";
const LINE_2 = "00000000-0000-4000-8000-0000000000a2";
const PRODUCT_1 = "00000000-0000-4000-8000-0000000000b1";
const PRODUCT_2 = "00000000-0000-4000-8000-0000000000b2";
const VARIANT_1 = "00000000-0000-4000-8000-0000000000c1";
const clock: Clock = { now: () => new Date("2026-12-10T10:00:00.000Z") };

interface Harness {
  readonly useCase: CreateReturnRequest;
  readonly repo: InMemoryReturnRequestRepository;
  readonly orders: InMemoryReturnOrders;
  readonly calls: string[];
}

function harness(
  options: {
    wrapOrders?: (inner: ReturnOrdersPort, calls: string[]) => ReturnOrdersPort;
    wrapRepo?: (
      inner: InMemoryReturnRequestRepository,
      calls: string[],
    ) => InMemoryReturnRequestRepository;
    unitOfWork?: TenantScopedUnitOfWork;
  } = {},
): Harness {
  const calls: string[] = [];
  let counter = 0;
  const ids: IdGenerator = {
    generate: () => `00000000-0000-4000-8000-0000000002${String((counter += 1)).padStart(2, "0")}`,
  };
  const outbox = new OutboxWriter({
    store: new InMemoryOutboxStore(),
    translator: new ReturnsEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "returns",
  });
  const repo = new InMemoryReturnRequestRepository({
    outbox,
    context: rootEventContext(ids),
    now: () => clock.now(),
  });
  const orders = new InMemoryReturnOrders();
  orders.seed(
    TENANT,
    ORDER,
    [
      { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: VARIANT_1, quantity: 3 },
      { orderItemRef: LINE_2, productRef: PRODUCT_2, variantRef: null, quantity: 1 },
    ],
    { open: false },
  );
  const useCase = new CreateReturnRequest({
    returns: options.wrapRepo?.(repo, calls) ?? repo,
    unitOfWork: options.unitOfWork ?? new InMemoryTenantScopedUnitOfWork(),
    orders: options.wrapOrders?.(orders, calls) ?? orders,
    idGenerator: ids,
    clock,
  });
  return { useCase, repo, orders, calls };
}

function input(overrides: Partial<CreateReturnRequestInput> = {}): CreateReturnRequestInput {
  return {
    tenantId: TENANT,
    orderRef: ORDER,
    items: [{ orderItemRef: LINE_1, quantity: 1, reasonCode: "defective" }],
    ...overrides,
  };
}

async function refusal(h: Harness, value: CreateReturnRequestInput): Promise<ReturnRefusalError> {
  const result = await h.useCase.execute(value);
  if (result.ok || !(result.error instanceof ReturnRefusalError)) {
    throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  }
  return result.error;
}

async function stored(h: Harness): Promise<number> {
  return (await h.repo.listByOrder(ORDER, TENANT)).length;
}

describe("CreateReturnRequest", () => {
  it("rejects an unknown, foreign-tenant or non-UUID order with 404 and inserts nothing", async () => {
    expect.hasAssertions();
    const h = harness();
    for (const orderRef of ["00000000-0000-4000-8000-0000000000ee", "order-1", "", "  "]) {
      const result = await h.useCase.execute(input({ orderRef }));
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
    }
    const foreign = await h.useCase.execute(input({ tenantId: "tenant-b" }));
    expect(!foreign.ok && foreign.error).toBeInstanceOf(NotFoundError);
    expect(await stored(h)).toBe(0);
  });

  it("rejects an empty item list and a non-UUID line ref as validation errors before any I/O", async () => {
    expect.hasAssertions();
    const h = harness({ wrapOrders: (inner, calls) => recordingOrders(inner, calls) });
    const empty = await h.useCase.execute(input({ items: [] }));
    expect(!empty.ok && empty.error).toBeInstanceOf(ValidationError);
    const bad = await h.useCase.execute(
      input({ items: [{ orderItemRef: "order-item-1", quantity: 1, reasonCode: "defective" }] }),
    );
    expect(!bad.ok && bad.error).toBeInstanceOf(ReturnRefusalError);
    expect(h.calls).toEqual([]);
  });

  it("rejects duplicate refs AFTER canonicalization (uppercase + padded spelling) with the offending field", async () => {
    expect.hasAssertions();
    const h = harness();
    const error = await refusal(
      h,
      input({
        items: [
          { orderItemRef: LINE_1, quantity: 1, reasonCode: "defective" },
          { orderItemRef: ` ${LINE_1.toUpperCase()} `, quantity: 1, reasonCode: "wrong_item" },
        ],
      }),
    );
    expect(error.refusalCode).toBe("RETURN_LINE_INVALID");
    expect(error.httpStatus).toBe(422);
    expect(error.fields).toEqual([
      { field: "items.1.orderItemRef", message: "duplicates items.0.orderItemRef" },
    ]);
    expect(await stored(h)).toBe(0);
  });

  it("rejects a line that is not on the order (422) and a supplied product that is not the line's product (422)", async () => {
    expect.hasAssertions();
    const h = harness();
    const unknownLine = await refusal(
      h,
      input({
        items: [
          { orderItemRef: "00000000-0000-4000-8000-0000000000a9", quantity: 1, reasonCode: "x" },
        ],
      }),
    );
    expect(unknownLine.fields[0]?.field).toBe("items.0.orderItemRef");
    const wrongProduct = await refusal(
      h,
      input({
        items: [{ orderItemRef: LINE_1, productRef: PRODUCT_2, quantity: 1, reasonCode: "x" }],
      }),
    );
    expect(wrongProduct.refusalCode).toBe("RETURN_LINE_INVALID");
    expect(wrongProduct.fields[0]?.field).toBe("items.0.productRef");
    expect(await stored(h)).toBe(0);
  });

  it("stores the order's authoritative product and variant, ignoring the request body, and the canonical order id", async () => {
    expect.hasAssertions();
    const h = harness();
    const result = await h.useCase.execute(
      input({
        orderRef: ` ${ORDER.toUpperCase()} `,
        items: [
          {
            orderItemRef: LINE_1.toUpperCase(),
            productRef: PRODUCT_1,
            quantity: 2,
            reasonCode: "defective",
          },
          { orderItemRef: LINE_2, quantity: 1, reasonCode: "wrong_item", reasonNote: "box" },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    const [created] = await h.repo.listByOrder(ORDER, TENANT);
    expect(created?.orderRef).toBe(ORDER);
    expect(
      created?.items.map((i) => [i.orderItemRef, i.productRef.value, i.variantRef, i.quantity]),
    ).toEqual([
      [LINE_1, PRODUCT_1, VARIANT_1, 2],
      [LINE_2, PRODUCT_2, null, 1],
    ]);
    expect(created?.createdAt).toEqual(clock.now());
  });

  it("rejects quantity 0, negative, fractional and unsafe as 422 with the field", async () => {
    expect.hasAssertions();
    const h = harness();
    for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      const error = await refusal(
        h,
        input({ items: [{ orderItemRef: LINE_1, quantity, reasonCode: "defective" }] }),
      );
      expect(error.fields[0]?.field, String(quantity)).toBe("items.0.quantity");
    }
    expect(await stored(h)).toBe(0);
  });

  it("refuses more than is left with 409 RETURN_QUANTITY_EXCEEDED and the per-line `available`", async () => {
    expect.hasAssertions();
    const h = harness();
    expect((await h.useCase.execute(input({ items: [line(LINE_1, 2)] }))).ok).toBe(true);
    const error = await refusal(h, input({ items: [line(LINE_1, 2)] }));
    expect(error.refusalCode).toBe("RETURN_QUANTITY_EXCEEDED");
    expect(error.httpStatus).toBe(409);
    expect(error.details).toEqual({
      lines: [{ orderItemRef: LINE_1, requested: 2, available: 1 }],
    });
    expect(await stored(h)).toBe(1);
  });

  it("a rejected earlier return frees its capacity again", async () => {
    expect.hasAssertions();
    const h = harness();
    const first = await h.useCase.execute(input({ items: [line(LINE_1, 3)] }));
    expect(first.ok && first.value.status).toBe("requested");
    expect((await refusal(h, input({ items: [line(LINE_1, 1)] }))).refusalCode).toBe(
      "RETURN_QUANTITY_EXCEEDED",
    );
    const earlier = await h.repo.findById(first.ok ? first.value.returnId : "", TENANT);
    earlier?.reject("00000000-0000-4000-8000-0000000003e1", clock.now());
    if (earlier !== null) await h.repo.save(earlier, TENANT);
    expect((await h.useCase.execute(input({ items: [line(LINE_1, 3)] }))).ok).toBe(true);
  });

  it("an order whose earlier returns need a manual review answers 409 RETURN_REVIEW_REQUIRED with the reasons", async () => {
    expect.hasAssertions();
    const h = harness();
    // legacy data: a return for MORE units than the order ever held (committed bypassing today's rule)
    const legacy = await h.useCase.execute(input({ items: [line(LINE_2, 1)] }));
    expect(legacy.ok).toBe(true);
    h.orders.seed(TENANT, ORDER, [
      { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: VARIANT_1, quantity: 3 },
      { orderItemRef: LINE_2, productRef: PRODUCT_2, variantRef: null, quantity: 0 },
    ]);
    const error = await refusal(h, input({ items: [line(LINE_2, 1)] }));
    expect(error.refusalCode).toBe("RETURN_REVIEW_REQUIRED");
    expect(error.httpStatus).toBe(409);
    expect(JSON.stringify(error.details)).toContain("OVERCOMMITTED");
    // a line the review does not touch is still blocked only when the review names it; the other line stays available
    const other = await h.useCase.execute(input({ items: [line(LINE_1, 1)] }));
    expect(other.ok).toBe(true);
  });

  it("a legacy order without any ledger or fulfilment evidence is still returnable (closed orders are returnable)", async () => {
    expect.hasAssertions();
    const h = harness();
    const result = await h.useCase.execute(input());
    expect(result.ok).toBe(true);
  });

  it("a cancelled order with no shipment evidence is refused 409 RETURN_ORDER_NOT_SHIPPED; with evidence it is returnable", async () => {
    expect.hasAssertions();
    const h = harness();
    const lines = [
      { orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: VARIANT_1, quantity: 3 },
    ];
    h.orders.seed(TENANT, ORDER, lines, { cancelled: true, open: false });
    const error = await refusal(h, input());
    expect(error.refusalCode).toBe("RETURN_ORDER_NOT_SHIPPED");
    expect(error.httpStatus).toBe(409);
    expect(error.details).toEqual({ orderRef: ORDER });
    expect(await stored(h)).toBe(0);
    h.orders.seed(TENANT, ORDER, lines, {
      cancelled: true,
      open: false,
      hasShipmentEvidence: true,
    });
    expect((await h.useCase.execute(input())).ok).toBe(true);
  });

  it("same key + same digest replays: same id, replay:true, no second row — also after capacity is exhausted", async () => {
    expect.hasAssertions();
    const h = harness();
    const first = await h.useCase.execute(
      input({ submissionKey: "key-1", items: [line(LINE_1, 3)] }),
    );
    const again = await h.useCase.execute(
      input({ submissionKey: "key-1", items: [line(LINE_1, 3)] }),
    );
    expect(first.ok && first.value.replay).toBe(false);
    expect(again.ok && again.value.replay).toBe(true);
    expect(again.ok && again.value.returnId).toBe(first.ok ? first.value.returnId : "");
    expect(await stored(h)).toBe(1);
  });

  it("a replay still answers when the order was cancelled meanwhile (replay precedes eligibility), but a changed product is refused", async () => {
    expect.hasAssertions();
    const h = harness();
    await h.useCase.execute(input({ submissionKey: "key-1" }));
    h.orders.seed(
      TENANT,
      ORDER,
      [{ orderItemRef: LINE_1, productRef: PRODUCT_1, variantRef: VARIANT_1, quantity: 3 }],
      { cancelled: true },
    );
    const again = await h.useCase.execute(input({ submissionKey: "key-1" }));
    expect(again.ok && again.value.replay).toBe(true);
    const wrongProduct = await refusal(
      h,
      input({
        submissionKey: "key-1",
        items: [
          { orderItemRef: LINE_1, productRef: PRODUCT_2, quantity: 1, reasonCode: "defective" },
        ],
      }),
    );
    expect(wrongProduct.refusalCode).toBe("RETURN_LINE_INVALID");
  });

  it("the digest is order-insensitive, case-insensitive on refs, and the same key spelled with another line order replays", async () => {
    expect.hasAssertions();
    const h = harness();
    const a = [line(LINE_1, 1), line(LINE_2, 1)];
    const b = [line(LINE_2.toUpperCase(), 1), line(LINE_1.toUpperCase(), 1)];
    await h.useCase.execute(input({ submissionKey: "k", items: a }));
    const replay = await h.useCase.execute(input({ submissionKey: "k", items: b }));
    expect(replay.ok && replay.value.replay).toBe(true);
    const canonical = computeSubmissionDigest(ORDER, [
      { ref: LINE_2, quantity: 1, reasonCode: "defective", reasonNote: undefined },
      { ref: LINE_1, quantity: 1, reasonCode: "defective", reasonNote: undefined },
    ]);
    expect(canonical).toMatch(/^[0-9a-f]{64}$/);
    expect(canonical).toBe(
      computeSubmissionDigest(ORDER, [
        { ref: LINE_1, quantity: 1, reasonCode: "defective", reasonNote: undefined },
        { ref: LINE_2, quantity: 1, reasonCode: "defective", reasonNote: undefined },
      ]),
    );
  });

  it("same key + changed payload (quantity, reason, note or order) is 409 RETURN_SUBMISSION_CONFLICT naming the existing return", async () => {
    expect.hasAssertions();
    const h = harness();
    const first = await h.useCase.execute(input({ submissionKey: "key-1" }));
    const existing = first.ok ? first.value.returnId : "";
    for (const items of [
      [line(LINE_1, 2)],
      [{ orderItemRef: LINE_1, quantity: 1, reasonCode: "other" }],
      [{ orderItemRef: LINE_1, quantity: 1, reasonCode: "defective", reasonNote: "scratch" }],
    ]) {
      const error = await refusal(h, input({ submissionKey: "key-1", items }));
      expect(error.refusalCode).toBe("RETURN_SUBMISSION_CONFLICT");
      expect(error.httpStatus).toBe(409);
      expect(error.details).toEqual({ returnId: existing });
    }
    expect(await stored(h)).toBe(1);
  });

  it("an over-long or empty key is a validation error and writes nothing", async () => {
    expect.hasAssertions();
    const h = harness();
    for (const submissionKey of ["", "k".repeat(201)]) {
      const result = await h.useCase.execute(input({ submissionKey }));
      expect(!result.ok && result.error).toBeInstanceOf(ValidationError);
    }
    expect((await h.useCase.execute(input({ submissionKey: "k".repeat(200) }))).ok).toBe(true);
  });

  it("no key = the documented legacy unkeyed create: two identical requests create two returns while capacity remains", async () => {
    expect.hasAssertions();
    const h = harness();
    const a = await h.useCase.execute(input());
    const b = await h.useCase.execute(input());
    expect(a.ok && b.ok && a.value.returnId !== b.value.returnId).toBe(true);
    expect(await stored(h)).toBe(2);
  });

  it("takes the order lock as the FIRST port call, before any repository read, in the same transaction", async () => {
    expect.hasAssertions();
    const txs = new Set<unknown>();
    const h = harness({
      wrapOrders: (inner, calls) => recordingOrders(inner, calls, txs),
      wrapRepo: (inner, calls) => recordingRepo(inner, calls, txs),
    });
    const result = await h.useCase.execute(input({ submissionKey: "key-1" }));
    expect(result.ok).toBe(true);
    expect(h.calls).toEqual([
      "orders.lockAndReadInTx",
      "repo.findBySubmissionKey",
      "repo.listByOrderTolerant",
      "repo.save",
    ]);
    expect(txs.size).toBe(1);
  });

  it("retries a ConcurrencyError and a 55P03 on a FRESH transaction, and does not retry a refusal", async () => {
    expect.hasAssertions();
    let opened = 0;
    const base = new InMemoryTenantScopedUnitOfWork();
    const counting: TenantScopedUnitOfWork = {
      run: (tenantId, work) => {
        opened += 1;
        return base.run(tenantId, work);
      },
    };
    let failures: Error[] = [
      new ConcurrencyError("version"),
      Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
    ];
    const h = harness({
      unitOfWork: counting,
      wrapOrders: (inner) => ({
        lockAndReadInTx: (...args) => {
          const next = failures.shift();
          if (next !== undefined) return Promise.reject(next);
          return inner.lockAndReadInTx(...args);
        },
        readInTx: (...args) => inner.readInTx(...args),
      }),
    });
    const created = await h.useCase.execute(input());
    expect(created.ok).toBe(true);
    expect(opened).toBe(3);
    expect(await stored(h)).toBe(1);

    opened = 0;
    const refused = await h.useCase.execute(input({ items: [line(LINE_1, 99)] }));
    expect(!refused.ok && refused.error).toBeInstanceOf(ReturnRefusalError);
    expect(opened).toBe(1);

    opened = 0;
    failures = [new UnexpectedError("boom")];
    await expect(h.useCase.execute(input())).rejects.toThrow("boom");
    expect(opened).toBe(1);
  });

  it("a thrown failure rolls the write back: a save followed by a failure leaves no row", async () => {
    expect.hasAssertions();
    const h = harness({
      wrapRepo: (inner) =>
        Object.assign(Object.create(inner) as InMemoryReturnRequestRepository, {
          save: async (...args: Parameters<InMemoryReturnRequestRepository["save"]>) => {
            await inner.save(...args);
            throw new Error("commit failed");
          },
        }),
    });
    await expect(h.useCase.execute(input())).rejects.toThrow("commit failed");
    expect(await stored(h)).toBe(0);
  });
});

describe("CreateReturnRequest: losing a concurrent key race (forced save collision)", () => {
  /**
   * The stale-miss double: the key is created by a concurrent winner AFTER this request's first key lookup but BEFORE
   * its insert. The repository therefore answers the FIRST lookup with "no such key" (what the database said before
   * the winner committed) and the loser's `save` collides on the unique index exactly as the real repository reports
   * it (`ConcurrencyError`); every later lookup is the real one.
   */
  async function lostRace(loserItems: ReturnType<typeof line>[]) {
    const txs: unknown[] = [];
    let lookups = 0;
    let saves = 0;
    let locks = 0;
    const h = harness({
      wrapOrders: (inner) => ({
        lockAndReadInTx: (...args) => {
          locks += 1;
          return inner.lockAndReadInTx(...args);
        },
        readInTx: (...args) => inner.readInTx(...args),
      }),
      wrapRepo: (inner) =>
        Object.assign(Object.create(inner) as InMemoryReturnRequestRepository, {
          findBySubmissionKey: async (
            ...args: Parameters<InMemoryReturnRequestRepository["findBySubmissionKey"]>
          ) => {
            lookups += 1;
            txs.push((args as readonly unknown[])[2]);
            return lookups === 1 ? null : inner.findBySubmissionKey(...args);
          },
          save: (...args: Parameters<InMemoryReturnRequestRepository["save"]>) => {
            saves += 1;
            // the winner already holds the key: the unique index rejects this insert
            return inner.save(...args);
          },
        }),
    });
    const winner = await h.useCase.execute(
      input({ submissionKey: "key-race", items: [line(LINE_1, 1)] }),
    );
    expect(winner.ok && winner.value.replay).toBe(false);
    // the winner's own key lookup was the first one; re-arm the double for the loser
    lookups = 0;
    saves = 0;
    locks = 0;
    txs.length = 0;
    const loser = await h.useCase.execute(input({ submissionKey: "key-race", items: loserItems }));
    return { h, winner, loser, lookups, saves, locks, txs };
  }

  it("equal digest: the loser's fresh transaction re-reads the key and REPLAYS the winner (200 shape), writing nothing", async () => {
    expect.hasAssertions();
    const { h, winner, loser, lookups, saves, locks, txs } = await lostRace([line(LINE_1, 1)]);
    expect(loser.ok && loser.value).toMatchObject({
      replay: true,
      returnId: winner.ok ? winner.value.returnId : "",
    });
    // attempt 1: stale miss + colliding save; attempt 2 (fresh tx): the real lookup finds the winner, no save
    expect({ lookups, saves, locks }).toEqual({ lookups: 2, saves: 1, locks: 2 });
    expect(txs[0]).not.toBe(txs[1]);
    expect(await stored(h)).toBe(1);
  });

  it("different digest: the loser's fresh re-read names the winner in RETURN_SUBMISSION_CONFLICT, and only the winner is persisted", async () => {
    expect.hasAssertions();
    const { h, winner, loser, lookups, saves } = await lostRace([line(LINE_1, 2)]);
    expect(!loser.ok && loser.error).toBeInstanceOf(ReturnRefusalError);
    expect(!loser.ok && loser.error instanceof ReturnRefusalError && loser.error.refusalCode).toBe(
      "RETURN_SUBMISSION_CONFLICT",
    );
    expect(!loser.ok && loser.error instanceof ReturnRefusalError && loser.error.details).toEqual({
      returnId: winner.ok ? winner.value.returnId : "",
    });
    expect({ lookups, saves }).toEqual({ lookups: 2, saves: 1 });
    expect(await stored(h)).toBe(1);
  });
});

function line(ref: string, quantity: number) {
  return { orderItemRef: ref, quantity, reasonCode: "defective" };
}

function recordingOrders(
  inner: ReturnOrdersPort,
  calls: string[],
  txs?: Set<unknown>,
): ReturnOrdersPort {
  return {
    lockAndReadInTx: (ref, tenant, tx): Promise<ReturnOrderFacts | null> => {
      calls.push("orders.lockAndReadInTx");
      txs?.add(tx);
      return inner.lockAndReadInTx(ref, tenant, tx);
    },
    readInTx: (ref, tenant, tx) => {
      calls.push("orders.readInTx");
      txs?.add(tx);
      return inner.readInTx(ref, tenant, tx);
    },
  };
}

function recordingRepo(
  inner: InMemoryReturnRequestRepository,
  calls: string[],
  txs: Set<unknown>,
): InMemoryReturnRequestRepository {
  const wrap = <K extends "findBySubmissionKey" | "listByOrderTolerant" | "save">(name: K) =>
    ((...args: unknown[]) => {
      calls.push(`repo.${name}`);
      txs.add(args[2]);
      return (inner[name] as (...a: unknown[]) => unknown)(...args);
    }) as InMemoryReturnRequestRepository[K];
  return Object.assign(Object.create(inner) as InMemoryReturnRequestRepository, {
    findBySubmissionKey: wrap("findBySubmissionKey"),
    listByOrderTolerant: wrap("listByOrderTolerant"),
    save: wrap("save"),
  });
}
