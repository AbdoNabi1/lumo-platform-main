import { describe, expect, it } from "vitest";
import { returnsRoutes } from "./returns-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  operatorStaff,
  placeTestOrderWithLines,
  viewerStaff,
} from "./testing/orders-harness";

const PRODUCT = "00000000-0000-4000-8000-0000000000b1";

async function setup(quantity = 3) {
  const admin = buildOrdersAdmin();
  const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT, quantity, variantRef: "variant-1" },
  ]);
  return { routes: returnsRoutes(admin), orderId, line: lineRefs[0] ?? "" };
}

const create = (
  routes: ReturnType<typeof returnsRoutes>,
  orderRef: string,
  line: string,
  quantity: number,
  options: {
    key?: string;
    principal?: typeof adminStaff;
    reasonCode?: string;
    productRef?: string;
  } = {},
) =>
  callRoute(
    routes,
    "POST",
    "/returns",
    {
      body: {
        orderRef,
        items: [
          {
            orderItemRef: line,
            quantity,
            reasonCode: options.reasonCode ?? "defective",
            ...(options.productRef === undefined ? {} : { productRef: options.productRef }),
          },
        ],
      },
      ...(options.key === undefined ? {} : { headers: { "idempotency-key": options.key } }),
    },
    options.principal ?? operatorStaff,
  );

describe("returns routes (create / list / newest)", () => {
  it("create validates against a REAL order: unknown order 404, line not on the order and a wrong product 422, authoritative product/variant stored", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup();
    expect((await create(routes, "00000000-0000-4000-8000-0000000000ee", line, 1)).status).toBe(
      404,
    );
    expect((await create(routes, "order-1", line, 1)).status).toBe(404);
    const unknownLine = await create(routes, orderId, "00000000-0000-4000-8000-0000000000a9", 1);
    expect(unknownLine.status).toBe(422);
    expect(unknownLine.body).toMatchObject({ fields: [{ field: "items.0.orderItemRef" }] });
    const wrongProduct = await create(routes, orderId, line, 1, { productRef: "other-product" });
    expect(wrongProduct.status).toBe(422);
    const ok = await create(routes, orderId, line, 1, { productRef: PRODUCT });
    expect(ok.status).toBe(201);
    const newest = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/return",
      { params: { orderId } },
      viewerStaff,
    );
    expect(newest.body).toMatchObject({
      status: "requested",
      items: [{ orderItemRef: line, productRef: PRODUCT, variantRef: "variant-1", quantity: 1 }],
      version: expect.any(Number),
      createdAt: expect.any(String),
    });
  });

  it("the plural list has the returnsUiVersion, ascending items, the server-side returnable answer, blocked null and no createRefusal", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup(3);
    await create(routes, orderId, line, 1);
    await create(routes, orderId, line, 1);
    const listed = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId: orderId.toUpperCase() } },
      viewerStaff,
    );
    expect(listed.status).toBe(200);
    const body = listed.body as { items: { id: string; createdAt: string }[] };
    expect(listed.body).toMatchObject({
      returnsUiVersion: "w3b1b3",
      orderRef: orderId,
      returnable: [
        {
          orderItemRef: line,
          productRef: PRODUCT,
          variantRef: "variant-1",
          ordered: 3,
          committed: 2,
          available: 1,
          blocked: false,
        },
      ],
      blocked: null,
      unreadable: [],
      createRefusal: null,
    });
    expect(body.items).toHaveLength(2);
    const times = body.items.map((i) => i.createdAt);
    expect([...times].sort()).toEqual(times);
  });

  it("the plural list answers [] with the full quantity for an order with no returns and 404 for an unknown order", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup(2);
    const empty = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId } },
      viewerStaff,
    );
    expect(empty.body).toMatchObject({
      items: [],
      returnable: [{ orderItemRef: line, available: 2, committed: 0 }],
    });
    const unknown = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId: "00000000-0000-4000-8000-0000000000ee" } },
      viewerStaff,
    );
    expect(unknown.status).toBe(404);
  });

  it("the singular GET answers the NEWEST return (additive fields only) and 404 when there is none", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup(3);
    expect(
      (
        await callRoute(
          routes,
          "GET",
          "/orders/:orderId/return",
          { params: { orderId } },
          viewerStaff,
        )
      ).status,
    ).toBe(404);
    const first = await create(routes, orderId, line, 1);
    const second = await create(routes, orderId, line, 2);
    const newest = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/return",
      { params: { orderId } },
      viewerStaff,
    );
    expect(newest.status).toBe(200);
    expect((newest.body as { id: string }).id).toBe((second.body as { returnId: string }).returnId);
    expect((newest.body as { id: string }).id).not.toBe(
      (first.body as { returnId: string }).returnId,
    );
  });

  it("a viewer is refused 403 on create and may read (list and newest); an operator creates 201", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup();
    expect((await create(routes, orderId, line, 1, { principal: viewerStaff })).status).toBe(403);
    expect((await create(routes, orderId, line, 1, { principal: operatorStaff })).status).toBe(201);
    const list = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId } },
      viewerStaff,
    );
    expect(list.status).toBe(200);
    expect((list.body as { items: unknown[] }).items).toHaveLength(1);
    expect(
      (
        await callRoute(
          routes,
          "GET",
          "/orders/:orderId/return",
          { params: { orderId } },
          viewerStaff,
        )
      ).status,
    ).toBe(200);
  });

  it("a keyed create replays: 200, the same return, no second row", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup();
    const first = await create(routes, orderId, line, 2, { key: "key-1" });
    const again = await create(routes, orderId, line, 2, { key: "key-1" });
    expect(first.status).toBe(201);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      returnId: (first.body as { returnId: string }).returnId,
      replay: true,
    });
    const list = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId } },
      adminStaff,
    );
    expect((list.body as { items: unknown[] }).items).toHaveLength(1);
  });

  it("the same key with a changed payload is 409 RETURN_SUBMISSION_CONFLICT naming the existing return", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup();
    const first = await create(routes, orderId, line, 1, { key: "key-1" });
    const changed = await create(routes, orderId, line, 2, { key: "key-1" });
    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId: (first.body as { returnId: string }).returnId },
    });
  });

  it("an Idempotency-Key header over 200 characters is 422 and creates nothing; 200 characters is accepted", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup();
    const tooLong = await create(routes, orderId, line, 1, { key: "k".repeat(201) });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body).toMatchObject({ fields: [{ field: "idempotency-key" }] });
    expect((await create(routes, orderId, line, 1, { key: "k".repeat(200) })).status).toBe(201);
    const list = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId } },
      adminStaff,
    );
    expect((list.body as { items: unknown[] }).items).toHaveLength(1);
  });

  it("over-capacity is 409 RETURN_QUANTITY_EXCEEDED with the per-line available; the create route is not registered as transport-idempotent", async () => {
    expect.hasAssertions();
    const { routes, orderId, line } = await setup(2);
    const refused = await create(routes, orderId, line, 3);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "RETURN_QUANTITY_EXCEEDED",
      details: { lines: [{ orderItemRef: line, requested: 3, available: 2 }] },
    });
    const route = routes.find((r) => r.method === "POST" && r.path === "/returns");
    expect(route?.idempotent).not.toBe(true);
    expect(HARNESS_TENANT).toBe("shop-a");
  });
});
