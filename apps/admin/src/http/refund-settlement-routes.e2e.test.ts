import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@platform/utils";
import { adminRoutes } from "./admin-routes";
import {
  MINUTE,
  OTHER_TENANT,
  ReadingRefundProvider,
  refundHttpHarness,
  ScriptedRefundProvider,
  SECOND,
  type RefundHttpHarness,
  type SeededRefund,
  type SentRequest,
} from "./testing/refund-http-harness";

/** Wave 3b-2a (T3): settling and re-checking a refund the provider did not confirm, over HTTP. */

const SETTLEMENT = "/payment-intents/:paymentIntentId/refunds/:refundId/settlement";
const CHECK = "/payment-intents/:paymentIntentId/refunds/:refundId/check";
const NOWHERE = "99999999-0000-4000-8000-000000000009";
const paid = { outcome: "paid", note: "Seen in the dashboard" };
const notPaid = { outcome: "not_paid", note: "Not in the dashboard" };

let h: RefundHttpHarness;
let reader: ReadingRefundProvider;
let orderId: string;
let paymentIntentId: string;

async function start(provider: ScriptedRefundProvider): Promise<void> {
  h = await refundHttpHarness(provider);
  ({ orderId, paymentIntentId } = await h.paidOrder());
}

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  reader = new ReadingRefundProvider();
  await start(reader);
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

const seed = (refund: Partial<SeededRefund> = {}) =>
  h.seedRefund(paymentIntentId, { key: "staff-key-1", sentAgoMs: 10 * MINUTE, ...refund });
const post = (
  action: "settlement" | "check",
  refundId: string,
  request: SentRequest = {},
  intentId = paymentIntentId,
) => h.send("POST", `/payment-intents/${intentId}/refunds/${refundId}/${action}`, request);
const settle = (refundId: string, body: unknown, request: SentRequest = {}) =>
  post("settlement", refundId, { ...request, body });
const check = (refundId: string, request: SentRequest = {}) => post("check", refundId, request);
const rowOf = async (refundId: string) =>
  (await h.intentOf(paymentIntentId)).refunds.find((row) => row.id.toString() === refundId)!;

describe("settlement", () => {
  it("Z4 paid: completes the refund and stores who, why and when", async () => {
    const refundId = await seed();

    expect(await settle(refundId, paid)).toEqual({
      status: 200,
      body: {
        paymentIntentId,
        status: "refunded",
        refundId,
        state: "completed",
        settledBy: "staff",
      },
    });

    expect(await rowOf(refundId)).toMatchObject({
      status: "completed",
      settledBy: "staff-admin",
      settlementNote: "Seen in the dashboard",
    });
    expect(h.provider.refunds).toHaveLength(0);
  });

  it("paid: the order says so at once, before the worker hears of it", async () => {
    const refundId = await seed();
    await settle(refundId, paid);
    expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: 1000 }]);
    const { body } = await h.send("GET", `/orders/${orderId}`);
    expect(body).toMatchObject({ paymentStatus: "refunded", refunds: [{ amountMinor: 1000 }] });
  });

  it("paid, but the order cannot be told now: the settlement still stands", async () => {
    const refundId = await seed();
    vi.spyOn(h.orders, "recordRefund").mockRejectedValue(new Error("database away"));
    expect(await settle(refundId, paid)).toMatchObject({
      status: 200,
      body: { state: "completed" },
    });
    expect((await rowOf(refundId)).status).toBe("completed");
    expect(await h.recordsOf(orderId)).toEqual([]);
  });

  it("Z6 not paid: fails the refund, and the money can be refunded again", async () => {
    const refundId = await seed();

    expect(await settle(refundId, notPaid)).toMatchObject({
      status: 200,
      body: { state: "refused", settledBy: "staff" },
    });

    expect(await rowOf(refundId)).toMatchObject({
      status: "failed",
      failureReason: "staff: not paid",
      settledBy: "staff-admin",
    });
    const again = await h.send("POST", `/orders/${orderId}/refund`, { body: {} });
    expect(again).toMatchObject({ status: 200, body: { refundedMinor: 1000 } });
  });

  it("Z5 the person is the signed-in one: a body that names another is refused", async () => {
    const refundId = await seed();
    for (const field of ["actorId", "settledBy"]) {
      expect((await settle(refundId, { ...paid, [field]: "someone-else" })).status).toBe(422);
    }
    expect((await rowOf(refundId)).status).toBe("pending");
  });

  it("Z7 not before 10 minutes after it was sent, and the provider is not asked", async () => {
    const refundId = await seed({ sentAgoMs: 10 * MINUTE - SECOND });

    expect(await settle(refundId, paid)).toMatchObject({
      status: 409,
      body: { code: "REFUND_NOT_SETTLEABLE" },
    });
    expect(reader.reads).toHaveLength(0);

    h.advance(SECOND);
    expect((await settle(refundId, paid)).status).toBe(200);
  });

  it.each<[string, Partial<SeededRefund>, string]>([
    ["never sent", { sentAgoMs: undefined, reservedAgoMs: 20 * MINUTE }, "pending"],
    ["completed", { settled: "completed" }, "completed"],
    ["failed", { settled: "failed" }, "failed"],
  ])("Z8 a refund that is %s cannot be settled and stays as it is", async (_n, state, status) => {
    const refundId = await seed(state);
    expect(await settle(refundId, notPaid)).toMatchObject({
      status: 409,
      body: { code: "REFUND_NOT_SETTLEABLE" },
    });
    expect(await rowOf(refundId)).toMatchObject({ status, settledBy: undefined });
  });

  it("Z9 the provider's own answer wins over the person", async () => {
    const refundId = await seed();
    reader.outcome = "completed";
    expect(await settle(refundId, notPaid)).toMatchObject({
      status: 200,
      body: { state: "completed", settledBy: "provider" },
    });
    expect(await rowOf(refundId)).toMatchObject({ status: "completed", settledBy: undefined });
  });

  it.each([
    { outcome: "maybe", note: "x" },
    { outcome: "paid" },
    { outcome: "paid", note: "" },
    { outcome: "paid", note: "   " },
    { outcome: "paid", note: "x".repeat(501) },
    { note: "x" },
    undefined,
  ])("Z10 a malformed decision is a 422 that never reaches Payments (%#)", async (body) => {
    const refundId = await seed();
    const decide = vi.spyOn(h.payments, "settleRefund");
    expect((await settle(refundId, body)).status).toBe(422);
    expect(decide).not.toHaveBeenCalled();
    expect((await rowOf(refundId)).status).toBe("pending");
  });
});

describe("check again", () => {
  it.each([
    ["completed", "completed", "completed"],
    ["refused", "refused", "failed"],
  ] as const)("asks once and settles when it was %s", async (outcome, state, status) => {
    const refundId = await seed({ sentAgoMs: SECOND });
    reader.outcome = outcome;

    expect(await check(refundId)).toMatchObject({
      status: 200,
      body: { refundId, state, settledBy: "provider" },
    });

    expect(reader.reads).toHaveLength(1);
    expect((await rowOf(refundId)).status).toBe(status);
    expect(reader.refunds).toHaveLength(0);
    expect(await h.recordsOf(orderId)).toHaveLength(outcome === "completed" ? 1 : 0);
  });

  it("still unknown: 200 unconfirmed, nothing written, nothing sent", async () => {
    const refundId = await seed({ sentAgoMs: 20 * MINUTE });
    expect(await check(refundId)).toEqual({
      status: 200,
      body: {
        paymentIntentId,
        status: "captured",
        refundId,
        state: "unconfirmed",
        settledBy: "none",
      },
    });
    expect((await rowOf(refundId)).status).toBe("pending");
    expect(reader.refunds).toHaveLength(0);
  });

  it("a provider that cannot be asked: the same answer", async () => {
    await h.close();
    await start(new ScriptedRefundProvider());
    const refundId = await seed();
    expect(await check(refundId)).toMatchObject({ status: 200, body: { state: "unconfirmed" } });
    expect(h.provider.refunds).toHaveLength(0);
  });

  it("the same Idempotency-Key header asks again instead of repeating a stored answer", async () => {
    const refundId = await seed();
    const headers = { "idempotency-key": "check-1" };
    await check(refundId, { headers });
    reader.outcome = "completed";
    expect(await check(refundId, { headers })).toMatchObject({ body: { state: "completed" } });
  });
});

describe.each(["settlement", "check"] as const)("who and what may reach %s", (action) => {
  const body = action === "settlement" ? paid : undefined;

  it.each([
    ["operator", 403],
    ["viewer", 403],
    [null, 401],
  ] as const)("Z1-Z3 %s is refused and the provider is not asked", async (role, status) => {
    const refundId = await seed();
    expect((await post(action, refundId, { role, body })).status).toBe(status);
    expect(reader.reads).toHaveLength(0);
    expect((await rowOf(refundId)).status).toBe("pending");
  });

  it("Z11 / Z12 another shop's, another payment's and an unknown refund are 404", async () => {
    const refundId = await seed();
    const other = await h.paidOrder();
    const answers = [
      await post(action, refundId, { tenant: OTHER_TENANT, body }),
      await post(action, refundId, { body }, other.paymentIntentId),
      await post(action, NOWHERE, { body }),
      await post(action, refundId, { body }, NOWHERE),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([404, 404, 404, 404]);
    expect((await rowOf(refundId)).status).toBe("pending");
  });

  it("Z10 a malformed id is a 422 and reaches no query", async () => {
    const refundId = await seed();
    const read = vi.spyOn(h.payments, action === "check" ? "checkRefund" : "settleRefund");
    expect((await post(action, "x", { body })).status).toBe(422);
    expect((await post(action, refundId, { body }, "x")).status).toBe(422);
    expect(read).not.toHaveBeenCalled();
  });
});

it("Z13 both routes need payments:refund and are not transport-idempotent", () => {
  const routes = adminRoutes(h.admin).filter((route) => [SETTLEMENT, CHECK].includes(route.path));
  expect(
    routes.map(({ method, path, permission, idempotent, version }) => ({
      method,
      path,
      permission,
      idempotent,
      version,
    })),
  ).toEqual(
    [SETTLEMENT, CHECK].map((path) => ({
      method: "POST",
      path,
      permission: "payments:refund",
      idempotent: undefined,
      version: 1,
    })),
  );
});
