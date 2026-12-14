import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireFulfillment } from "../composition";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { OrderLineFact, OrderLinesPort } from "./ports";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT_A = "00000000-0000-4000-8000-0000000000a1";
const TENANT_B = "00000000-0000-4000-8000-0000000000b2";
const ORDER = "00000000-0000-4000-8000-000000000001";

const LINES: readonly OrderLineFact[] = [
  { orderItemRef: "line-1", productRef: "product-1", variantRef: "variant-red", quantity: 2 },
  { orderItemRef: "line-2", productRef: "product-1", variantRef: "variant-blue", quantity: 1 },
  { orderItemRef: "line-3", productRef: "product-2", variantRef: null, quantity: 1 },
];

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => `id-${(counter += 1)}` };
}

const clock: Clock = { now: () => new Date("2026-07-12T00:00:00.000Z") };

/** An order-lines reader that knows ONE order in ONE tenant — every other tenant/order answers null. */
function linesFor(tenantId: string, orderRef: string, lines: readonly OrderLineFact[] = LINES) {
  const linesOf = vi.fn((ref: string, tenant: string, _tx: unknown) =>
    Promise.resolve(tenant === tenantId && ref === orderRef ? lines : null),
  );
  const port: OrderLinesPort = { linesOfInTx: linesOf };
  return { port, linesOf };
}

function wire(orderLines?: OrderLinesPort) {
  return wireFulfillment({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
    ...(orderLines === undefined ? {} : { orderLines }),
  });
}

async function createOne(
  app: ReturnType<typeof wire>,
  items: readonly Record<string, unknown>[],
  tenantId = TENANT_A,
) {
  return app.fulfillment.create({
    tenantId,
    orderRef: ORDER,
    items: items as never,
  });
}

async function stored(app: ReturnType<typeof wire>, tenantId = TENANT_A) {
  const found = await app.fulfillment.getByOrder({ tenantId, orderRef: ORDER });
  return found.status === 200 ? (found.body as FulfillmentOrder) : null;
}

function fieldsOf(response: { body: unknown }): readonly string[] {
  return ((response.body as { fields?: { field: string }[] }).fields ?? []).map(
    (field) => field.field,
  );
}

describe("CreateFulfillment — order-line / variant refs (R4)", () => {
  it("stores supplied refs on the item and reads them back", async () => {
    const { port } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const created = await createOne(app, [
      { productRef: "product-1", quantity: 2, orderItemRef: "line-1", variantRef: "variant-red" },
    ]);

    expect(created.status).toBe(201);
    const [item] = (await stored(app))?.items ?? [];
    expect(item?.orderItemRef).toBe("line-1");
    expect(item?.variantRef).toBe("variant-red");
  });

  it("fills a missing variantRef from the order line when the line has one", async () => {
    const { port } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const created = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "line-2" },
    ]);

    expect(created.status).toBe(201);
    const [item] = (await stored(app))?.items ?? [];
    expect(item?.variantRef).toBe("variant-blue");
  });

  it("leaves the variant absent for a variant-less line", async () => {
    const { port } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    expect(
      (await createOne(app, [{ productRef: "product-2", quantity: 1, orderItemRef: "line-3" }]))
        .status,
    ).toBe(201);
    const [item] = (await stored(app))?.items ?? [];
    expect(item?.orderItemRef).toBe("line-3");
    expect(item?.variantRef).toBeUndefined();
  });

  it("resolves the order line from a unique (product, variant) when only the variant is sent", async () => {
    const { port } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const created = await createOne(app, [
      { productRef: "product-1", quantity: 1, variantRef: "variant-blue" },
    ]);

    expect(created.status).toBe(201);
    const [item] = (await stored(app))?.items ?? [];
    expect(item?.orderItemRef).toBe("line-2");
    expect(item?.variantRef).toBe("variant-blue");
  });

  it("refuses a variant-only item that matches no line, or more than one line", async () => {
    const duplicated: readonly OrderLineFact[] = [
      { orderItemRef: "line-a", productRef: "product-1", variantRef: "v", quantity: 1 },
      { orderItemRef: "line-b", productRef: "product-1", variantRef: "v", quantity: 1 },
    ];
    const none = wire(linesFor(TENANT_A, ORDER).port);
    const many = wire(linesFor(TENANT_A, ORDER, duplicated).port);

    const noMatch = await createOne(none, [
      { productRef: "product-1", quantity: 1, variantRef: "variant-green" },
    ]);
    const ambiguous = await createOne(many, [
      { productRef: "product-1", quantity: 1, variantRef: "v" },
    ]);

    expect(noMatch.status).toBe(422);
    expect(fieldsOf(noMatch)).toEqual(["items[0].variantRef"]);
    expect(ambiguous.status).toBe(422);
    expect(await stored(none)).toBeNull();
    expect(await stored(many)).toBeNull();
  });

  it("refuses an orderItemRef whose product does not match the line", async () => {
    const app = wire(linesFor(TENANT_A, ORDER).port);

    const response = await createOne(app, [
      { productRef: "product-2", quantity: 1, orderItemRef: "line-1" },
    ]);

    expect(response.status).toBe(422);
    expect(fieldsOf(response)).toEqual(["items[0].productRef"]);
    expect(await stored(app)).toBeNull();
  });

  it("refuses a variant that disagrees with the line, including a variant sent for a variant-less line", async () => {
    const app = wire(linesFor(TENANT_A, ORDER).port);

    const wrong = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "line-1", variantRef: "variant-blue" },
    ]);
    const forVariantLess = await createOne(app, [
      { productRef: "product-2", quantity: 1, orderItemRef: "line-3", variantRef: "variant-red" },
    ]);

    expect(wrong.status).toBe(422);
    expect(fieldsOf(wrong)).toEqual(["items[0].variantRef"]);
    expect(forVariantLess.status).toBe(422);
    expect(fieldsOf(forVariantLess)).toEqual(["items[0].variantRef"]);
    expect(await stored(app)).toBeNull();
  });

  it("answers an unknown line with a field error, never a 404", async () => {
    const app = wire(linesFor(TENANT_A, ORDER).port);

    const response = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "no-such-line" },
    ]);

    expect(response.status).toBe(422);
    expect(fieldsOf(response)).toEqual(["items[0].orderItemRef"]);
  });

  it("answers another tenant's order with a non-disclosing 404 (nothing written for either tenant)", async () => {
    const { port, linesOf } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const response = await createOne(
      app,
      [{ productRef: "product-1", quantity: 1, orderItemRef: "line-1" }],
      TENANT_B,
    );

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ code: "NOT_FOUND", message: "Order not found" });
    expect(linesOf).toHaveBeenCalledWith(ORDER, TENANT_B, undefined);
    expect(await stored(app, TENANT_B)).toBeNull();
    expect(await stored(app, TENANT_A)).toBeNull();
  });

  it("collects the errors of every bad item in one validation error", async () => {
    const app = wire(linesFor(TENANT_A, ORDER).port);

    const response = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "line-1" },
      { productRef: "product-1", quantity: 1, orderItemRef: "ghost" },
      { productRef: "product-2", quantity: 1, orderItemRef: "line-1" },
    ]);

    expect(response.status).toBe(422);
    expect(fieldsOf(response)).toEqual(["items[1].orderItemRef", "items[2].productRef"]);
  });

  it("resolves a ref-less item (old client) to its unique line and persists the canonical refs", async () => {
    const { port, linesOf } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const created = await createOne(app, [{ productRef: "product-2", quantity: 1 }]);

    expect(created.status).toBe(201);
    expect(linesOf).toHaveBeenCalledTimes(1);
    const [item] = (await stored(app))?.items ?? [];
    expect(item?.orderItemRef).toBe("line-3");
    expect(item?.variantRef).toBeUndefined();
  });

  it("refuses a ref-less item whose product has several lines (422, nothing written)", async () => {
    const app = wire(linesFor(TENANT_A, ORDER).port);

    const response = await createOne(app, [{ productRef: "product-1", quantity: 1 }]);

    expect(response.status).toBe(422);
    expect(fieldsOf(response)).toEqual(["items[0].productRef"]);
    expect(await stored(app)).toBeNull();
  });

  it("treats blank refs as absent and still resolves the line", async () => {
    const { port } = linesFor(TENANT_A, ORDER);
    const app = wire(port);

    const created = await createOne(app, [
      { productRef: "product-2", quantity: 1, orderItemRef: "  ", variantRef: "" },
    ]);

    expect(created.status).toBe(201);
    expect(((await stored(app))?.items ?? [])[0]?.orderItemRef).toBe("line-3");
  });

  it("writes nothing and rejects when the order facts are unavailable (outage ≠ no lines)", async () => {
    const app = wire({ linesOfInTx: () => Promise.reject(new Error("orders down")) });

    await expect(
      createOne(app, [{ productRef: "product-1", quantity: 1, orderItemRef: "line-1" }]),
    ).rejects.toThrow("orders down");

    expect(await stored(app)).toBeNull();
  });

  it("refuses EVERY create (ref-bearing or not) with a 404 when no order reader is wired (default NoOrderLines)", async () => {
    const app = wire();

    const refBearing = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "line-1" },
    ]);
    const refLess = await createOne(app, [{ productRef: "product-1", quantity: 1 }]);

    expect(refBearing.status).toBe(404);
    expect(refLess.status).toBe(404);
    expect(await stored(app)).toBeNull();
  });

  it("rejects refs longer than 200 characters on the item itself", async () => {
    const app = wire(
      linesFor(TENANT_A, ORDER, [
        { orderItemRef: "x".repeat(201), productRef: "product-1", variantRef: null, quantity: 1 },
      ]).port,
    );

    const response = await createOne(app, [
      { productRef: "product-1", quantity: 1, orderItemRef: "x".repeat(201) },
    ]);

    expect(response.status).toBe(422);
  });
});
