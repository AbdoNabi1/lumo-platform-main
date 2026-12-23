import { beforeEach, describe, expect, it } from "vitest";
import { appendInspectionHistory } from "@platform/returns/testing";
import { returnsRoutes } from "./returns-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  operatorStaff,
  placeTestOrderWithLines,
  returnRequestRepositoryOf,
  viewerStaff,
} from "./testing/orders-harness";
import { controllerDriver, seedSingleVariantProduct } from "./testing/seed-catalog";
import { controllerStockDriver, seedStock } from "./testing/seed-stock";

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

// ---- wave 3b-1b-3 T2b: receipt evidence, inspection completion, reject, bypass guards ---------------------------------

type Routes = ReturnType<typeof returnsRoutes>;
type Staff = typeof adminStaff;

const post = (
  routes: Routes,
  returnId: string,
  action: string,
  body: unknown,
  principal: Staff = operatorStaff,
) =>
  callRoute(
    routes,
    "POST",
    `/returns/:returnId/${action}`,
    { params: { returnId }, body },
    principal,
  );

/** Runs a body through the route's REAL zod schema (callRoute hands the handler parsed input, so validation is here). */
function parseBody(routes: Routes, path: string, body: unknown) {
  const route = routes.find((r) => r.method === "POST" && r.path === path);
  if (route?.schema.body === undefined) throw new Error(`no body schema for ${path}`);
  return route.schema.body.safeParse(body);
}

/** A two-unit return taken to `rma_generated` through the public routes. */
async function atRma() {
  const { routes, orderId, line } = await setup(2);
  const created = await create(routes, orderId, line, 2);
  const returnId = (created.body as { returnId: string }).returnId;
  expect((await post(routes, returnId, "decision", { approved: true }, adminStaff)).status).toBe(
    200,
  );
  expect((await post(routes, returnId, "rma", { rmaNumber: "RMA-1" }, adminStaff)).status).toBe(
    200,
  );
  return { routes, orderId, line, returnId };
}

/** {@link atRma} that also hands back the wired admin (for the test-only repository seam). */
async function atRmaWithAdmin() {
  const admin = buildOrdersAdmin();
  const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT, quantity: 2, variantRef: "variant-1" },
  ]);
  const routes = returnsRoutes(admin);
  const line = lineRefs[0] ?? "";
  const created = await create(routes, orderId, line, 2);
  const returnId = (created.body as { returnId: string }).returnId;
  await post(routes, returnId, "decision", { approved: true }, adminStaff);
  await post(routes, returnId, "rma", { rmaNumber: "RMA-1" }, adminStaff);
  return { routes, orderId, line, returnId, admin };
}

async function newest(routes: Routes, orderId: string) {
  const response = await callRoute(
    routes,
    "GET",
    "/orders/:orderId/return",
    { params: { orderId } },
    viewerStaff,
  );
  return response.body as {
    status: string;
    version: number;
    receipt: { kind: string; actorId: string; note: string | null } | null;
    receiptEvidence: string;
    inspectionReview: boolean;
    rejection: { actorId: string; note: string | null } | null;
    items: {
      inspection: {
        state: string;
        passed: boolean | null;
        confirmedQuantity: number | null;
        actorId: string | null;
      } | null;
    }[];
  };
}

describe("returns routes (wave 3b-1b-3 T2b: evidence, inspection, reject, bypass guards)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("mark-received: a viewer is 403, an operator records the manual receipt as THEMSELVES (200), the replay is 200 duplicate", async () => {
    const { routes, orderId, returnId } = await atRma();
    expect((await post(routes, returnId, "mark-received", {}, viewerStaff)).status).toBe(403);
    expect((await newest(routes, orderId)).receipt).toBeNull();

    const first = await post(routes, returnId, "mark-received", { note: "box intact" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "package_received", duplicate: false, version: 4 });
    const replay = await post(
      routes,
      returnId,
      "mark-received",
      { note: "box intact" },
      adminStaff,
    );
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ duplicate: true, version: 4 });

    const view = await newest(routes, orderId);
    expect(view.receipt).toMatchObject({ kind: "manual", actorId: "staff-op", note: "box intact" });
    expect(view.receiptEvidence).toBe("recorded");
    const changed = await post(routes, returnId, "mark-received", { note: "different" });
    expect(changed.status).toBe(409);
  });

  it("mark-received and receive never take evidence facts from the body: a forged actor, time, kind, source or callback is stripped by the schema", () => {
    const routes = returnsRoutes(buildOrdersAdmin());
    const forged = {
      note: "ok",
      actorId: "someone-else",
      at: "2020-01-01T00:00:00.000Z",
      kind: "manual_receipt",
      source: "manual",
      callbackId: "manual_receipt",
      attestedFor: "legacy_state",
    };
    const parsed = parseBody(routes, "/returns/:returnId/mark-received", forged);
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data).toEqual({ note: "ok" });
    expect(
      parseBody(routes, "/returns/:returnId/mark-received", { note: "x".repeat(501) }).success,
    ).toBe(false);
    expect(parseBody(routes, "/returns/:returnId/mark-received", { note: "" }).success).toBe(false);
    expect(
      parseBody(routes, "/returns/:returnId/mark-received", { expectedVersion: -1 }).success,
    ).toBe(false);
    const receive = parseBody(routes, "/returns/:returnId/receive", {
      source: "warehouse-1",
      callbackId: "cb-1",
      actorId: "someone-else",
      kind: "manual_receipt",
    });
    expect(receive.success && receive.data).toEqual({ source: "warehouse-1", callbackId: "cb-1" });
  });

  it("legacy /receive stores a LEGACY staff receipt attributed to the principal, however its source and callback are spelled; mark-received then re-attests it as manual", async () => {
    const { routes, orderId, returnId } = await atRma();
    const received = await post(routes, returnId, "receive", {
      source: "manual",
      callbackId: "manual_receipt",
    });
    expect(received.status).toBe(200);
    expect(received.body).toMatchObject({ status: "package_received", duplicate: false });
    const legacy = await newest(routes, orderId);
    expect(legacy.receipt).toMatchObject({ kind: "legacy_staff_receipt", actorId: "staff-op" });

    const again = await post(routes, returnId, "receive", {
      source: "manual",
      callbackId: "manual_receipt",
    });
    expect(again.body).toMatchObject({ duplicate: true });

    const reattested = await post(routes, returnId, "mark-received", {}, adminStaff);
    expect(reattested.status).toBe(200);
    expect(reattested.body).toMatchObject({ status: "package_received", duplicate: false });
    const view = await newest(routes, orderId);
    expect(view.receipt).toMatchObject({ kind: "manual", actorId: "staff-admin" });
    expect(view.status).toBe("package_received");
  });

  it("inspection REQUIRES confirmedQuantity (an old client is refused before the handler) and the actor is never a body field", () => {
    const routes = returnsRoutes(buildOrdersAdmin());
    const path = "/returns/:returnId/inspection";
    expect(parseBody(routes, path, { itemRef: "l1", passed: true }).success).toBe(false);
    for (const confirmedQuantity of [0, -1, 1.5, "2"]) {
      expect(
        parseBody(routes, path, { itemRef: "l1", passed: true, confirmedQuantity }).success,
      ).toBe(false);
    }
    const parsed = parseBody(routes, path, {
      itemRef: "l1",
      passed: true,
      confirmedQuantity: 2,
      actorId: "forged",
      expectedVersion: 3,
    });
    expect(parsed.success && parsed.data).toEqual({
      itemRef: "l1",
      passed: true,
      confirmedQuantity: 2,
      expectedVersion: 3,
    });
  });

  it("inspection: a viewer is 403; the full quantity by an operator completes the return as THAT operator; a wrong quantity is 422; the replay is 200 unchanged; a changed result is 409", async () => {
    const { routes, orderId, line, returnId } = await atRma();
    await post(routes, returnId, "mark-received", {});
    const body = { itemRef: line, passed: true, confirmedQuantity: 2 };
    expect((await post(routes, returnId, "inspection", body, viewerStaff)).status).toBe(403);
    expect(
      (await post(routes, returnId, "inspection", { ...body, confirmedQuantity: 1 })).status,
    ).toBe(422);
    expect((await newest(routes, orderId)).status).toBe("package_received");

    const done = await post(routes, returnId, "inspection", body);
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({
      status: "inspection_completed",
      changed: true,
      completed: true,
    });
    const replay = await post(routes, returnId, "inspection", body, adminStaff);
    expect(replay.body).toMatchObject({
      status: "inspection_completed",
      changed: false,
      completed: false,
    });
    const flipped = await post(routes, returnId, "inspection", { ...body, passed: false });
    expect(flipped.status).toBe(409);
    expect(flipped.body).toMatchObject({
      code: "RETURN_INSPECTION_CONFLICT",
      details: { itemRef: line, stored: { passed: true, note: null } },
    });
    const view = await newest(routes, orderId);
    expect(view.items[0]?.inspection).toMatchObject({
      passed: true,
      confirmedQuantity: 2,
      actorId: "staff-op",
    });
  });

  it("a stale expectedVersion on a new fact is 409 RETURN_STALE naming the current version; an exact replay still answers 200", async () => {
    const { routes, returnId } = await atRma();
    // an RMA-generated return is at version 3 (create, approve, rma): the first receipt names that version
    const tooOld = await post(routes, returnId, "mark-received", { expectedVersion: 2 });
    expect(tooOld.status).toBe(409);
    expect(tooOld.body).toMatchObject({
      code: "RETURN_STALE",
      details: { currentVersion: 3, currentStatus: "rma_generated" },
    });
    expect((await post(routes, returnId, "mark-received", { expectedVersion: 3 })).status).toBe(
      200,
    );
    const stale = await post(routes, returnId, "mark-received", {
      note: "late",
      expectedVersion: 3,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      code: "RETURN_STALE",
      details: { currentVersion: 4, currentStatus: "package_received" },
    });
    const replay = await post(routes, returnId, "mark-received", { expectedVersion: 3 });
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ duplicate: true, version: 4 });
  });

  it("reject-items: a viewer is 403, an operator rejects as themselves with the note (200), the replay is 200, another note is 409, and no receipt or inspection is invented", async () => {
    const { routes, orderId, line, returnId } = await atRma();
    await post(routes, returnId, "mark-received", {});
    expect((await post(routes, returnId, "reject-items", {})).status).toBe(409); // not inspected yet
    await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: false,
      confirmedQuantity: 2,
    });
    expect((await post(routes, returnId, "reject-items", {}, viewerStaff)).status).toBe(403);

    const rejected = await post(routes, returnId, "reject-items", { note: "damaged" });
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({ status: "items_rejected" });
    expect(
      (await post(routes, returnId, "reject-items", { note: "damaged" }, adminStaff)).status,
    ).toBe(200);
    expect((await post(routes, returnId, "reject-items", { note: "other" })).status).toBe(409);
    const view = await newest(routes, orderId);
    expect(view.rejection).toMatchObject({ actorId: "staff-op", note: "damaged" });
    expect(view.receipt).toMatchObject({ kind: "manual" });
    // closing remains the generic transition's one job
    expect((await post(routes, returnId, "transitions", { toStatus: "closed" })).status).toBe(200);
  });

  it("legacy /accept ALWAYS answers 409 UPDATE_REQUIRED (even for a fully inspected return and an old-shaped body) and changes nothing", async () => {
    const { routes, orderId, line, returnId } = await atRma();
    await post(routes, returnId, "mark-received", {});
    await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: 2,
    });
    const before = await newest(routes, orderId);
    expect(before.status).toBe("inspection_completed");

    const legacyBody = { items: [{ orderItemRef: line, disposition: "restock" }] };
    expect(parseBody(routes, "/returns/:returnId/accept", legacyBody).success).toBe(true);
    const refused = await post(routes, returnId, "accept", legacyBody);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "UPDATE_REQUIRED",
      details: { requiredUiVersion: "w3b1b3", endpoint: "accept-decision" },
    });
    const after = await newest(routes, orderId);
    expect(after).toEqual(before);
    expect(
      after.items.every(
        (i) => !("disposition" in i) || (i as { disposition?: unknown }).disposition === null,
      ),
    ).toBe(true);
    // still authorized first: a viewer is 403, not 409
    expect((await post(routes, returnId, "accept", legacyBody, viewerStaff)).status).toBe(403);
    // and not transport-idempotent, so a cached response can never pin the refusal
    const route = routes.find((r) => r.method === "POST" && r.path === "/returns/:returnId/accept");
    expect(route?.idempotent).not.toBe(true);
  });

  it("legacy /accept moves NO stock: a real inventory row, its levels, its adjustment history and every outbox stay exactly as they were", async () => {
    const admin = buildOrdersAdmin();
    const product = await seedSingleVariantProduct(
      controllerDriver(admin.publicReads.products, HARNESS_TENANT),
      "SKU-RET-1",
      1000,
      "EGP",
    );
    const warehouseId = await seedStock(
      controllerStockDriver(admin.inventory, adminStaff, HARNESS_TENANT),
      { productId: product.productId, variantId: product.variantId, quantity: 5 },
    );
    // a receipt WITH an actor writes a history (adjustment) row too: seven on hand, one adjustment entry
    const received = await admin.inventory.receiveStock(adminStaff, {
      tenantId: HARNESS_TENANT,
      productId: product.productId,
      variantId: product.variantId,
      warehouseId,
      quantity: 2,
      actorId: adminStaff.id,
    });
    expect(received.status).toBe(200);
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: product.productId, quantity: 2, variantRef: product.variantId },
    ]);
    const routes = returnsRoutes(admin);
    const line = lineRefs[0] ?? "";
    const created = await create(routes, orderId, line, 2);
    expect(created.status).toBe(201);
    const returnId = (created.body as { returnId: string }).returnId;
    await post(routes, returnId, "decision", { approved: true }, adminStaff);
    await post(routes, returnId, "rma", { rmaNumber: "RMA-1" }, adminStaff);
    await post(routes, returnId, "mark-received", {});
    await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: 2,
    });

    const stock = async () => {
      const levels = await admin.inventory.listStockLevels(adminStaff, {
        tenantId: HARNESS_TENANT,
      });
      const adjustments = await admin.inventory.listAdjustments(adminStaff, {
        tenantId: HARNESS_TENANT,
        productId: product.productId,
      });
      expect(levels.status).toBe(200);
      expect(adjustments.status).toBe(200);
      return JSON.parse(JSON.stringify({ levels: levels.body, adjustments: adjustments.body })) as {
        levels: unknown;
        adjustments: unknown;
      };
    };
    // flush everything pending first so the final drain can only see what the legacy accept caused
    await admin.drainOutbox();
    const before = await stock();
    // the baseline is a REAL row (not an empty read): seven units on hand and a history entry for the receipt
    expect(JSON.stringify(before.levels)).toContain(product.variantId);
    expect(JSON.stringify(before.levels)).toMatch(/"onHand":7/);
    expect(JSON.stringify(before.adjustments)).toContain(product.variantId);
    const returnBefore = await newest(routes, orderId);
    expect(returnBefore.status).toBe("inspection_completed");

    const refused = await post(routes, returnId, "accept", {
      items: [{ orderItemRef: line, disposition: "restock" }],
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "UPDATE_REQUIRED" });

    expect(await stock()).toEqual(before);
    expect(await admin.drainOutbox()).toBe(0);
    expect(await newest(routes, orderId)).toEqual(returnBefore);
  });

  it("the generic transition refuses a named edge with 409 USE_NAMED_ACTION and the owning action, changing nothing; an invalid edge is a plain 409", async () => {
    const { routes, orderId, line, returnId } = await atRma();
    const received = await post(routes, returnId, "transitions", { toStatus: "package_received" });
    expect(received.status).toBe(409);
    expect(received.body).toMatchObject({
      code: "USE_NAMED_ACTION",
      details: {
        fromStatus: "rma_generated",
        toStatus: "package_received",
        action: "mark-received",
      },
    });
    expect((await newest(routes, orderId)).status).toBe("rma_generated");

    await post(routes, returnId, "mark-received", {});
    await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: 2,
    });
    for (const [toStatus, action] of [
      ["items_accepted", "accept-decision"],
      ["items_rejected", "reject-items"],
    ] as const) {
      const refused = await post(routes, returnId, "transitions", { toStatus });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "USE_NAMED_ACTION", details: { action } });
    }
    const invalid = await post(routes, returnId, "transitions", { toStatus: "approved" });
    expect(invalid.status).toBe(409);
    expect((invalid.body as { code: string }).code).not.toBe("USE_NAMED_ACTION");
    expect((await newest(routes, orderId)).status).toBe("inspection_completed");
  });

  it("surfaces ambiguous inspection history on read instead of projecting the last entry as a clean pass", async () => {
    const { routes, orderId, line, returnId, admin } = await atRmaWithAdmin();
    await post(routes, returnId, "mark-received", {});
    await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: 2,
    });
    const clean = await newest(routes, orderId);
    expect(clean.inspectionReview).toBe(false);
    expect(clean.items[0]?.inspection).toMatchObject({
      state: "full",
      passed: true,
      actorId: "staff-op",
    });

    // a SECOND full entry that contradicts the first (history a pre-wave or hand-edited row can hold)
    await appendInspectionHistory(returnRequestRepositoryOf(admin), {
      tenantId: HARNESS_TENANT,
      returnId,
      entries: [{ itemRef: line, passed: false, actorId: "staff-admin", confirmedQuantity: 2 }],
      ids: { generate: () => crypto.randomUUID() },
      at: new Date("2026-07-06T10:00:00.000Z"),
    });
    const ambiguous = await newest(routes, orderId);
    expect(ambiguous.inspectionReview).toBe(true);
    expect(ambiguous.items[0]?.inspection).toMatchObject({
      state: "review",
      passed: null,
      confirmedQuantity: null,
      actorId: null,
    });
    // and the write side refuses it with the review code, changing nothing
    const refused = await post(routes, returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: 2,
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "RETURN_REVIEW_REQUIRED" });
    expect((await newest(routes, orderId)).version).toBe(ambiguous.version);
  });

  it("registers the new routes under the existing permissions (no new permission string) and none of them as transport-idempotent", () => {
    const routes = returnsRoutes(buildOrdersAdmin());
    const find = (path: string) => routes.find((r) => r.method === "POST" && r.path === path);
    expect(find("/returns/:returnId/mark-received")).toMatchObject({
      permission: "returns:receive",
      version: 1,
    });
    expect(find("/returns/:returnId/reject-items")).toMatchObject({
      permission: "returns:accept",
      version: 1,
    });
    expect(find("/returns/:returnId/inspection")).toMatchObject({
      permission: "returns:inspection",
    });
    for (const path of [
      "/returns/:returnId/mark-received",
      "/returns/:returnId/reject-items",
      "/returns/:returnId/inspection",
      "/returns/:returnId/receive",
      "/returns/:returnId/accept",
    ]) {
      expect(find(path)?.idempotent, path).not.toBe(true);
    }
  });

  it("registers accept-decision under returns:accept, off the transport cache; identities are stripped and the body shape is strict", () => {
    expect.hasAssertions();
    const routes = returnsRoutes(buildOrdersAdmin());
    const path = "/returns/:returnId/accept-decision";
    const route = routes.find((r) => r.method === "POST" && r.path === path);
    expect(route).toMatchObject({ permission: "returns:accept", version: 1 });
    expect(route?.idempotent).not.toBe(true);
    const line = { orderItemRef: "l1", disposition: "restock" };
    const parsed = parseBody(routes, path, { items: [line], actorId: "forged", tenantId: "t" });
    expect(parsed.success && parsed.data).toEqual({ items: [line] });
    for (const bad of [
      { items: [] },
      { items: Array.from({ length: 101 }, () => line) },
      { items: [{ ...line, disposition: "burn" }] },
      { items: [{ ...line, itemId: "row-1" }] },
      { items: [line], expectedVersion: 1.5 },
    ]) {
      expect(parseBody(routes, path, bad).success).toBe(false);
    }
  });
});

/** A quantity-4 line with two fully inspected returns (1 and 2 units) and, unless `trailing` is false, a requested one. */
async function twoInspected(options: Parameters<typeof buildOrdersAdmin>[0] = {}, trailing = true) {
  const admin = buildOrdersAdmin(options);
  const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT, quantity: 4, variantRef: "variant-1" },
  ]);
  const routes = returnsRoutes(admin);
  const line = lineRefs[0] ?? "";
  const inspectedIds: string[] = [];
  const post = async (returnId: string, action: string, body: unknown) => {
    const reply = await callRoute(
      routes,
      "POST",
      `/returns/:returnId/${action}`,
      { params: { returnId }, body },
      adminStaff,
    );
    expect([action, reply.status]).toEqual([action, 200]);
  };
  for (const quantity of [1, 2]) {
    const created = await create(routes, orderId, line, quantity);
    const returnId = (created.body as { returnId: string }).returnId;
    await post(returnId, "decision", { approved: true });
    await post(returnId, "rma", { rmaNumber: `RMA-${quantity}` });
    await post(returnId, "mark-received", {});
    await post(returnId, "inspection", {
      itemRef: line,
      passed: true,
      confirmedQuantity: quantity,
    });
    inspectedIds.push(returnId);
  }
  if (trailing) await create(routes, orderId, line, 1);
  const list = async () => {
    const listed = await callRoute(
      routes,
      "GET",
      "/orders/:orderId/returns",
      { params: { orderId } },
      viewerStaff,
    );
    expect(listed.status).toBe(200);
    return (listed.body as { items: (Record<string, unknown> & { id: string })[] }).items;
  };
  return { routes, orderId, line, inspectedIds, list };
}

describe("returns routes (accept preview projection)", () => {
  it("each inspection_completed return carries ITS OWN preview, previewed as the authenticated reader; other statuses carry none", async () => {
    expect.hasAssertions();
    const actors: string[] = [];
    const f = await twoInspected({
      wrapReturnStockPort: (real) => ({
        apply: (request, tx) => real.apply(request, tx),
        preview: (request, tx) => {
          actors.push(request.actorId);
          return real.preview(request, tx);
        },
      }),
    });
    const items = await f.list();
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [index, quantity] of [1, 2].entries()) {
      expect(byId.get(f.inspectedIds[index] ?? "")?.acceptPreview).toMatchObject({
        lines: [{ orderItemRef: f.line, requestedQuantity: quantity, shipmentPending: false }],
      });
    }
    const others = items.filter((item) => !f.inspectedIds.includes(item.id));
    expect(others).toHaveLength(1);
    expect(others[0]).not.toHaveProperty("acceptPreview");
    expect(actors).toEqual(["staff-viewer", "staff-viewer"]);
  });

  it("a preview that cannot be read is explicitly { unavailable: true }, on the list and on the singular read, never omitted", async () => {
    expect.hasAssertions();
    const f = await twoInspected(
      {
        wrapReturnStockPort: (real) => ({
          apply: (request, tx) => real.apply(request, tx),
          preview: () => Promise.reject(new Error("stock read failed")),
        }),
      },
      false,
    );
    const items = await f.list();
    for (const id of f.inspectedIds) {
      expect(items.find((item) => item.id === id)?.acceptPreview).toEqual({ unavailable: true });
    }
    // the singular read computes no preview: for an inspection_completed return it says so instead of omitting it
    const single = await callRoute(
      f.routes,
      "GET",
      "/orders/:orderId/return",
      { params: { orderId: f.orderId } },
      viewerStaff,
    );
    expect(single.body).toMatchObject({
      status: "inspection_completed",
      acceptPreview: { unavailable: true },
    });
  });
});
