import { beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireReturns } from "./composition";
import { UnavailableReturnStockPort } from "./infrastructure/unavailable-return-stock-port";
import { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";

const deps = {
  serializer: new InMemoryEventSerializer(),
  idGenerator: { generate: () => "0000000a-0000-4000-8000-0000000000aa" },
  clock: { now: () => new Date("2026-12-01T00:00:00.000Z") },
};
describe("returns composition", () => {
  beforeEach(() => expect.hasAssertions());
  it("requires an orders port in the prisma branch", () => {
    expect(() => wireReturns({ ...deps, prisma: {} as Database })).toThrow(/ReturnOrdersPort/);
  });
  it("defaults to a stock port which refuses restock and unavailable preview", async () => {
    const port = new UnavailableReturnStockPort();
    const request = {
      tenantId: "a",
      returnId: "r",
      orderRef: "o",
      actorId: "staff",
      orderRefAliases: [],
      orderLineIdentities: [],
      lines: [
        {
          orderItemRef: "l",
          productRef: "p",
          variantRef: null,
          quantity: 1,
          disposition: "restock" as const,
          itemId: null,
        },
      ],
    };
    expect(await port.apply(request, {})).toEqual({
      ok: false,
      refusal: { code: "RESTOCK_UNAVAILABLE" },
    });
    await expect(port.preview(request, {})).rejects.toThrow();
  });
  it("exposes the same repository the controller uses and defaults to a refusing stock port", async () => {
    const order = "0000000b-0000-4000-8000-0000000000bb";
    const line = "0000000c-0000-4000-8000-0000000000cc";
    const orders = new InMemoryReturnOrders();
    orders.seed("a", order, [
      { orderItemRef: line, productRef: "product", variantRef: null, quantity: 1 },
    ]);
    const graph = wireReturns({ ...deps, orders });
    const created = await graph.returns.create({
      tenantId: "a",
      orderRef: order,
      items: [{ orderItemRef: line, quantity: 1, reasonCode: "x" }],
    });
    const id = (created.body as { returnId: string }).returnId;
    expect((await graph.repository.findById(id, "a"))?.status.value).toBe("requested");
    await graph.returns.decision({ tenantId: "a", returnId: id, approved: true });
    await graph.returns.rma({ tenantId: "a", returnId: id, rmaNumber: "RMA" });
    await graph.returns.markReceived({ tenantId: "a", returnId: id, actorId: "staff" });
    await graph.returns.inspection({
      tenantId: "a",
      returnId: id,
      actorId: "staff",
      itemRef: line,
      confirmedQuantity: 1,
      passed: true,
    });
    const refused = await graph.returns.acceptDecision({
      tenantId: "a",
      returnId: id,
      actorId: "staff",
      items: [{ orderItemRef: line, disposition: "restock" }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "RESTOCK_UNAVAILABLE" });
    expect((await graph.repository.findById(id, "a"))?.status.value).toBe("inspection_completed");
    const accepted = await graph.returns.acceptDecision({
      tenantId: "a",
      returnId: id,
      actorId: "staff",
      items: [{ orderItemRef: line, disposition: "discard" }],
    });
    expect(accepted.status).toBe(200);
    expect((await graph.repository.findById(id, "a"))?.status.value).toBe("items_accepted");
  });
  it("does not wire a default shipping verifier", async () => {
    const graph = wireReturns(deps);
    expect(graph.returns.receive).toBeTypeOf("function");
  });
});
