import type { Database, TransactionClient } from "@platform/db";
import type { OutboxWriter } from "@platform/messaging";
import { describe, expect, it, vi } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { FulfillmentStatus } from "../domain/value-objects/fulfillment-status";
import { PrismaFulfillmentOrderRepository } from "./prisma-fulfillment-order-repository";

interface FindManyArgs {
  readonly where: { readonly tenantId?: string; readonly orderRef?: { readonly in: string[] } };
  readonly orderBy?: unknown;
}

function row(id: string, orderRef: string, status: string) {
  return {
    id,
    tenantId: "tenant-a",
    orderRef,
    items: [{ productRef: "product-1", quantity: 1 }],
    status,
    carrierReference: {},
    trackingNumber: null,
    packages: [],
    deliveredAt: null,
    version: 1,
    attempts: [],
  };
}

function repo() {
  return new PrismaFulfillmentOrderRepository({
    prisma: {} as unknown as Database,
    outbox: {} as unknown as OutboxWriter<TransactionClient>,
    context: {} as never,
  });
}

function txReturning(rows: ReturnType<typeof row>[]) {
  const findMany = vi.fn().mockResolvedValue(rows);
  const tx = { fulfillmentOrder: { findMany } } as unknown as TransactionClient;
  return { tx, findMany };
}

describe("PrismaFulfillmentOrderRepository.findByOrderRefs", () => {
  it("reads every requested order in ONE query, scoped to the tenant", async () => {
    const { tx, findMany } = txReturning([row("fo-1", "order-1", "confirmed")]);

    await repo().findByOrderRefs(["order-1", "order-2", "order-3"], "tenant-a", tx);

    expect(findMany).toHaveBeenCalledTimes(1);
    const args = findMany.mock.calls[0]?.[0] as FindManyArgs;
    expect(args.where.tenantId).toBe("tenant-a");
    expect(args.where.orderRef).toEqual({ in: ["order-1", "order-2", "order-3"] });
  });

  it("returns the most recently opened fulfillment order per order, keyed by order ref", async () => {
    // Newest first, as the query orders them: the first row seen for an order ref wins.
    const { tx, findMany } = txReturning([
      row("fo-new", "order-1", "picking_started"),
      row("fo-old", "order-1", "cancelled"),
      row("fo-2", "order-2", "delivered"),
    ]);

    const found = await repo().findByOrderRefs(["order-1", "order-2"], "tenant-a", tx);

    expect((findMany.mock.calls[0]?.[0] as FindManyArgs).orderBy).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
    expect(found.get("order-1")?.id.toString()).toBe("fo-new");
    expect(found.get("order-2")?.status.value).toBe("delivered");
    expect(found.size).toBe(2);
  });

  it("does not touch the database for an empty list", async () => {
    const { tx, findMany } = txReturning([]);

    const found = await repo().findByOrderRefs([], "tenant-a", tx);

    expect(found.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe("PrismaFulfillmentOrderRepository.findByOrderRef", () => {
  it("returns the most recently opened fulfillment order, so it agrees with the batched read", async () => {
    const findFirst = vi.fn().mockResolvedValue(row("fo-new", "order-1", "picking_started"));
    const tx = { fulfillmentOrder: { findFirst } } as unknown as TransactionClient;

    const found = await repo().findByOrderRef("order-1", "tenant-a", tx);

    expect(found?.id.toString()).toBe("fo-new");
    const args = findFirst.mock.calls[0]?.[0] as FindManyArgs;
    expect(args.where).toMatchObject({ tenantId: "tenant-a", orderRef: "order-1" });
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });

  it("looking a fulfillment order up by its id is unaffected", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const tx = { fulfillmentOrder: { findFirst } } as unknown as TransactionClient;

    expect(await repo().findById("fo-1", "tenant-a", tx)).toBeNull();

    expect((findFirst.mock.calls[0]?.[0] as FindManyArgs).orderBy).toBeUndefined();
  });
});

function aggregate(version: number, status: "tracking_assigned" | "created") {
  const product = ProductRef.create("product-1");
  const item = product.ok ? FulfillmentItem.create(product.value, 1) : null;
  if (item === null || !item.ok) throw new Error("invalid fixture");
  return FulfillmentOrder.reconstitute(
    UniqueEntityId.from("fo-1"),
    "order-1",
    [item.value],
    FulfillmentStatus.from(status),
    version,
    { manualCarrierName: "Local Courier", trackingUrl: "https://track.example/1" },
  );
}

function saveHarness() {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const create = vi.fn().mockResolvedValue({});
  const createMany = vi.fn().mockResolvedValue({ count: 0 });
  const write = vi.fn().mockResolvedValue(undefined);
  const tx = {
    fulfillmentOrder: { updateMany, create },
    fulfillmentAttempt: { createMany },
  } as unknown as TransactionClient;
  const repository = new PrismaFulfillmentOrderRepository({
    prisma: {} as unknown as Database,
    outbox: { write } as unknown as OutboxWriter<TransactionClient>,
    context: {} as never,
  });
  return { repository, tx, updateMany, create, write };
}

describe("PrismaFulfillmentOrderRepository.save — wave 3b-1b columns", () => {
  it("a status update writes the manual fields and the dispatch marker (never drops them)", async () => {
    const { repository, tx, updateMany } = saveHarness();
    const order = aggregate(3, "tracking_assigned");
    order.dispatch("evt-1", new Date("2026-12-13T10:00:00.000Z"));

    await repository.save(order, "tenant-a", tx);

    const data = (updateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      status: "shipment_dispatched",
      manualCarrierName: "Local Courier",
      trackingUrl: "https://track.example/1",
      dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
    });
  });

  it("a status-only update of a legacy row writes nulls for the new columns, not undefined", async () => {
    const { repository, tx, updateMany } = saveHarness();
    const order = FulfillmentOrder.reconstitute(
      UniqueEntityId.from("fo-1"),
      "order-1",
      [],
      FulfillmentStatus.from("shipment_dispatched"),
      2,
    );
    order.markInTransit("evt-1", new Date(0));

    await repository.save(order, "tenant-a", tx);

    const data = (updateMany.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({ manualCarrierName: null, trackingUrl: null, dispatchedAt: null });
  });

  it("an insert carries the three columns through the spread row", async () => {
    const { repository, tx, create } = saveHarness();

    await repository.save(aggregate(0, "created"), "tenant-a", tx);

    const data = (create.mock.calls[0]?.[0] as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      manualCarrierName: "Local Courier",
      trackingUrl: "https://track.example/1",
      dispatchedAt: null,
      tenantId: "tenant-a",
    });
  });

  it("when the save throws, the aggregate's events were not published and the error escapes", async () => {
    const { repository, tx, updateMany, write } = saveHarness();
    updateMany.mockRejectedValue(new Error("db down"));
    const order = aggregate(3, "tracking_assigned");
    order.dispatch("evt-1", new Date(0));

    await expect(repository.save(order, "tenant-a", tx)).rejects.toThrow("db down");

    expect(write).not.toHaveBeenCalled();
  });
});

describe("PrismaFulfillmentOrderRepository.findAllByOrderRef", () => {
  it("reads every fulfilment of the order in this tenant, oldest first, in one query", async () => {
    const { tx, findMany } = txReturning([
      row("fo-old", "order-1", "cancelled"),
      row("fo-new", "order-1", "shipment_dispatched"),
    ]);

    const found = await repo().findAllByOrderRef("order-1", "tenant-a", tx);

    expect(findMany).toHaveBeenCalledTimes(1);
    const args = findMany.mock.calls[0]?.[0] as FindManyArgs;
    expect(args.where).toEqual({ tenantId: "tenant-a", orderRef: "order-1" });
    expect(args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(found.map((order) => order.id.toString())).toEqual(["fo-old", "fo-new"]);
  });

  it("is an empty list for an order with none", async () => {
    const { tx } = txReturning([]);

    expect(await repo().findAllByOrderRef("order-9", "tenant-a", tx)).toEqual([]);
  });
});

describe("PrismaFulfillmentOrderRepository.findAllByOrderRefs (wave 3b-1b-2)", () => {
  it("reads every fulfilment of every requested order in ONE tenant-scoped query, de-duplicating the refs", async () => {
    const { tx, findMany } = txReturning([row("fo-1", "order-1", "created")]);

    await repo().findAllByOrderRefs(["order-1", "order-2", "order-1"], "tenant-a", tx);

    expect(findMany).toHaveBeenCalledTimes(1);
    const args = findMany.mock.calls[0]?.[0] as FindManyArgs & { readonly include?: unknown };
    expect(args.where).toEqual({ tenantId: "tenant-a", orderRef: { in: ["order-1", "order-2"] } });
    // Oldest first with an `id` tie-break, and no attempt log is hydrated.
    expect(args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(args.include).toBeUndefined();
  });

  it("groups the rows per order ref in the order the query returned them, and omits orders without rows", async () => {
    const { tx } = txReturning([
      row("fo-1a", "order-1", "shipment_dispatched"),
      row("fo-2a", "order-2", "created"),
      row("fo-1b", "order-1", "picking_started"),
    ]);

    const found = await repo().findAllByOrderRefs(
      ["order-1", "order-2", "order-3"],
      "tenant-a",
      tx,
    );

    expect([...found.keys()].sort()).toEqual(["order-1", "order-2"]);
    expect(found.get("order-1")?.map((order) => order.id.toString())).toEqual(["fo-1a", "fo-1b"]);
    expect(found.get("order-2")?.map((order) => order.status.value)).toEqual(["created"]);
    expect(found.has("order-3")).toBe(false);
  });

  it("hydrates every aggregate with an empty attempt log", async () => {
    const withAttempt = {
      ...row("fo-1", "order-1", "failed"),
      attempts: [
        {
          id: "a-1",
          kind: "reservation",
          outcome: "failure",
          reference: null,
          occurredAt: new Date(0),
        },
      ],
    };
    const { tx } = txReturning([withAttempt as unknown as ReturnType<typeof row>]);

    const found = await repo().findAllByOrderRefs(["order-1"], "tenant-a", tx);

    expect(found.get("order-1")?.[0]?.attempts).toEqual([]);
  });

  it("does not touch the database for an empty list", async () => {
    const { tx, findMany } = txReturning([]);

    const found = await repo().findAllByOrderRefs([], "tenant-a", tx);

    expect(found.size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it("a failed read rejects (it never answers an empty map)", async () => {
    const findMany = vi.fn().mockRejectedValue(new Error("db down"));
    const tx = { fulfillmentOrder: { findMany } } as unknown as TransactionClient;

    await expect(repo().findAllByOrderRefs(["order-1"], "tenant-a", tx)).rejects.toThrow("db down");
  });
});
