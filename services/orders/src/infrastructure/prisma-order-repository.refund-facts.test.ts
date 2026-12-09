import { beforeEach, describe, expect, it } from "vitest";
import { rootEventContext } from "@platform/messaging";
import { ListOrders } from "../application/list-orders.use-case";
import {
  REFUND_FACTS_UNAVAILABLE_CODE,
  RefundFactsUnavailableError,
} from "../domain/refund-facts-unavailable.error";
import { OrderController } from "../interfaces/order.controller";
import { PrismaOrderRepository } from "./prisma-order-repository";

beforeEach(() => {
  expect.hasAssertions();
});

const CAUSE = "connection refused: db password hunter2";

/**
 * A transaction client whose refund-ID query (`$queryRaw`, the seam both predicates read through) rejects
 * with a database cause. Every other read records its call and answers nothing, so a test can prove that no
 * order row was read after the refund facts failed.
 */
function failingRefundIdTx() {
  const reads: { readonly model: string; readonly method: string }[] = [];
  const delegate = (model: string) =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => () => {
          reads.push({ model, method });
          return Promise.resolve(method === "findMany" ? [] : null);
        },
      },
    );
  const tx = new Proxy(
    {
      $queryRaw: () => Promise.reject(new Error(CAUSE)),
      $executeRaw: () => Promise.resolve(1),
    },
    {
      get: (target, key: string) =>
        key in target ? (target as Record<string, unknown>)[key] : delegate(key),
    },
  );
  const prisma = { $transaction: (fn: (client: unknown) => Promise<unknown>) => fn(tx) };
  return { tx, prisma, reads };
}

function repositoryOver(prisma: unknown): PrismaOrderRepository {
  return new PrismaOrderRepository({
    prisma: prisma as never,
    outbox: { write: () => Promise.resolve() } as never,
    context: rootEventContext({ generate: () => "evt" }),
  });
}

const PREDICATES = [
  ["pending (the Unpaid view)", { paymentStatus: "pending" }],
  ["partially_refunded", { paymentStatus: "partially_refunded" }],
  ["pending with lifecycle-status pagination", { paymentStatus: "pending", status: "paid" }],
  [
    "partially_refunded with lifecycle-status pagination",
    { paymentStatus: "partially_refunded", status: "paid" },
  ],
  [
    "pending, open and unarchived (Unpaid / Unfulfilled scan)",
    { paymentStatus: "pending", open: true, archived: false, first: 100 },
  ],
] as const;

describe("PrismaOrderRepository.list when the refund-ID query fails", () => {
  it.each(PREDICATES)(
    "%s: rejects with the named RefundFactsUnavailableError, reads no order and leaks no cause",
    async (_name, query) => {
      const { tx, reads } = failingRefundIdTx();
      const repository = repositoryOver({});

      const failure = await repository.list(query, "t-1", tx).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(RefundFactsUnavailableError);
      expect((failure as RefundFactsUnavailableError).code).toBe(REFUND_FACTS_UNAVAILABLE_CODE);
      expect((failure as Error).message).not.toContain("hunter2");
      expect((failure as Error).cause).toBeUndefined();
      expect(reads.filter((read) => read.method === "findMany")).toEqual([]);
    },
  );

  it("does not touch the refund-ID query for a list without a payment predicate", async () => {
    const { tx } = failingRefundIdTx();
    const page = await repositoryOver({}).list({ status: "paid" }, "t-1", tx);
    expect(page.items).toEqual([]);
  });

  it("is a failed ListOrders result (never an empty page) through the real read-scoped path", async () => {
    const { prisma } = failingRefundIdTx();
    const listOrders = new ListOrders({ orders: repositoryOver(prisma) });

    const result = await listOrders.execute({
      tenantId: "t-1",
      paymentStatus: "partially_refunded",
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(RefundFactsUnavailableError);
  });

  it("is a generic 503 from the controller: no rows, no cause text", async () => {
    const { prisma } = failingRefundIdTx();
    const controller = new OrderController({
      listOrders: new ListOrders({ orders: repositoryOver(prisma) }),
    } as never);

    const response = await controller.listOrders({ tenantId: "t-1", paymentStatus: "pending" });

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: REFUND_FACTS_UNAVAILABLE_CODE });
    expect(JSON.stringify(response.body)).not.toContain("hunter2");
    expect(response.body).not.toHaveProperty("items");
  });

  it("still lets any other repository failure propagate unchanged", async () => {
    const listOrders = new ListOrders({
      orders: { list: () => Promise.reject(new Error("pool exhausted")) } as never,
    });
    await expect(listOrders.execute({ tenantId: "t-1" })).rejects.toThrow("pool exhausted");
  });
});
